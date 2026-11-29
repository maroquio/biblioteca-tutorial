import type { RedisClient } from "bun";
import { emailSender } from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { enqueue, queue, type Job } from "../../../infrastructure/queue";
import { redisKey } from "../../../infrastructure/redis";
import type { EmailSender } from "../../../shared/EmailSender";
import { circulationDependencies } from "./dependencies";
import { receiptEmail } from "./receiptEmail";

export const LOAN_RECEIPT_STREAM = redisKey("circulacao", "fila", "comprovantes");

/** A mensagem leva só o id do empréstimo: o resto, o worker lê na hora de enviar. */
export type LoanReceiptTask = { loanId: number };

/** O que aconteceu com um pedido de comprovante. O worker escreve isso no log. */
export type ReceiptOutcome = "enviado" | "já enviado" | "empréstimo não encontrado" | "sem remetente";

type LoanRow = {
  id: number;
  readerId: number;
  copyId: number;
  loanedOn: string;
  dueOn: string;
  receiptSentAt: Date | null;
};

/**
 * Manda o comprovante do empréstimo ao leitor, uma vez só. Lança quando o envio
 * falha: no worker, sem o XACK, a fila entrega a mensagem de novo mais tarde.
 */
export async function sendLoanReceipt(loanId: number, sender: EmailSender | null = emailSender): Promise<ReceiptOutcome> {
  // 1. sem remetente (sender null), devolva "sem remetente" sem tocar em nada
  if (!sender) return "sem remetente";

  // 2. leia o empréstimo no Postgres; se ele não existe, "empréstimo não encontrado"
  const [loan] = await sql<LoanRow[]>`
    SELECT id, leitor_id AS "readerId", exemplar_id AS "copyId",
           data_emprestimo AS "loanedOn", data_prevista_devolucao AS "dueOn",
           comprovante_enviado_em AS "receiptSentAt"
    FROM emprestimos
    WHERE id = ${loanId}
  `;
  if (!loan) return "empréstimo não encontrado";

  // 3. com comprovante_enviado_em preenchida, "já enviado": a fila entrega cada
  //    mensagem pelo menos uma vez, e o leitor não pode receber dois e-mails
  if (loan.receiptSentAt !== null) return "já enviado";

  // 4. pela porta CirculationLookup, busque o nome e o e-mail ATUAIS do leitor e
  //    o título e o número de registro do exemplar (o e-mail mora em Leitores)
  const [, lookup] = circulationDependencies(sql);
  const reader = await lookup.reader(loan.readerId);
  const copy = await lookup.copy(loan.copyId);
  if (!reader || !copy) return "empréstimo não encontrado";

  // 5. monte a mensagem com receiptEmail, de ./receiptEmail, e envie com sender.send
  const email = receiptEmail({
    loanId: loan.id,
    readerName: reader.name,
    readerEmail: reader.email,
    bookTitle: copy.bookTitle,
    registrationNumber: copy.registrationNumber,
    loanedOn: loan.loanedOn,
    dueOn: loan.dueOn,
  });

  await sender.send(email);

  // 6. marque comprovante_enviado_em e devolva "enviado". Marcar depois de enviar
  //    garante que um envio que falhou não deixa a coluna preenchida.
  await sql`UPDATE emprestimos SET comprovante_enviado_em = NOW() WHERE id = ${loan.id}`;
  return "enviado";
}

/**
 * UC19: pede o comprovante e volta na hora. Quem chama precisa estar depois do
 * COMMIT do empréstimo.
 */
export async function scheduleLoanReceipt(
  loanId: number,
  { client = queue, sender = emailSender }: { client?: RedisClient | null; sender?: EmailSender | null } = {},
): Promise<void> {
  const task: LoanReceiptTask = { loanId };
  if (await enqueue(LOAN_RECEIPT_STREAM, task, client)) return;

  try {
    await sendLoanReceipt(loanId, sender);
  } catch (error) {
    console.warn(`Aviso: falha ao enviar comprovante do empréstimo ${loanId} sem fila:`, error);
  }
}

/**
 * A tarefa do lado do worker, como bookIndexJob.
 */
export function loanReceiptJob(sender: EmailSender | null = emailSender): Job<LoanReceiptTask> {
  return {
    stream: LOAN_RECEIPT_STREAM,
    async handle(task) {
      if (!task || typeof task.loanId !== "number" || !Number.isInteger(task.loanId)) {
        throw new Error("Tarefa de comprovante sem o id do empréstimo");
      }
      const outcome = await sendLoanReceipt(task.loanId, sender);
      console.log(`Comprovante do empréstimo ${task.loanId}: ${outcome}`);
    },
  };
}
