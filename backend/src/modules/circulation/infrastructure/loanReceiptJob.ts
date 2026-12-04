import type { RedisClient } from "bun";
import { emailSender } from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { enqueue, queue, type Job } from "../../../infrastructure/queue";
import { redisKey } from "../../../infrastructure/redis";
import { PostgresCirculationLookup } from "../../../integration/PostgresCirculationLookup";
import type { EmailSender } from "../../../shared/EmailSender";
import { receiptEmail } from "./receiptEmail";

/** A mensagem leva só o id do empréstimo: o resto, o worker lê na hora de enviar. */
export type LoanReceiptTask = { loanId: number };

/** O que aconteceu com um pedido de comprovante. O worker escreve isso no log. */
export type ReceiptOutcome = "enviado" | "já enviado" | "empréstimo não encontrado" | "sem remetente";

const LOAN_RECEIPT_STREAM = redisKey("circulacao", "fila", "comprovantes");

/**
 * Manda o comprovante do empréstimo ao leitor, uma vez só. Lança quando o envio
 * falha: no worker, sem o XACK, a fila entrega a mensagem de novo mais tarde.
 *
 * A marcação condicional reserva o envio para um único worker. Se a operação
 * falhar antes da conclusão, a reserva é desfeita para permitir nova tentativa.
 */
export async function sendLoanReceipt(loanId: number, sender: EmailSender | null = emailSender): Promise<ReceiptOutcome> {
  if (!sender) return "sem remetente";

  const [loan] = await sql`
    SELECT id, leitor_id AS "readerId", exemplar_id AS "copyId",
      data_emprestimo AS "loanedOn", data_prevista_devolucao AS "dueOn",
      comprovante_enviado_em AS "receiptSentAt"
    FROM emprestimos WHERE id = ${loanId}
  `;
  if (!loan) return "empréstimo não encontrado";
  if (loan.receiptSentAt) return "já enviado";

  const [claimed] = await sql`UPDATE emprestimos SET comprovante_enviado_em = CURRENT_TIMESTAMP
    WHERE id = ${loanId} AND comprovante_enviado_em IS NULL RETURNING id`;
  if (!claimed) return "já enviado";

  try {
    const lookup = new PostgresCirculationLookup(sql);
    const [reader, copy] = await Promise.all([
      lookup.reader(Number(loan.readerId)),
      lookup.copy(Number(loan.copyId)),
    ]);
    if (!reader) throw new Error(`Leitor ${loan.readerId} do empréstimo ${loanId} não encontrado`);
    if (!copy) throw new Error(`Exemplar ${loan.copyId} do empréstimo ${loanId} não encontrado`);

    await sender.send(receiptEmail({
      loanId: Number(loan.id),
      readerName: reader.name,
      readerEmail: reader.email,
      bookTitle: copy.bookTitle,
      registrationNumber: copy.registrationNumber,
      loanedOn: loan.loanedOn,
      dueOn: loan.dueOn,
    }));
  } catch (error) {
    await sql`UPDATE emprestimos SET comprovante_enviado_em = NULL WHERE id = ${loanId}`;
    throw error;
  }
  return "enviado";
}

/**
 * UC19: pede o comprovante e volta na hora. Quem chama precisa estar depois do
 * COMMIT do empréstimo.
 *
 * Publica só o identificador; sem fila ou se ela estiver indisponível, envia
 * localmente sem transformar uma falha de e-mail em erro do empréstimo.
 */
export async function scheduleLoanReceipt(
  loanId: number,
  { client = queue, sender = emailSender }: { client?: RedisClient | null; sender?: EmailSender | null } = {},
): Promise<void> {
  if (await enqueue(LOAN_RECEIPT_STREAM, { loanId }, client)) return;

  try {
    await sendLoanReceipt(loanId, sender);
  } catch (error) {
    console.warn(`Não foi possível enviar o comprovante do empréstimo ${loanId}: ${(error as Error).message}`);
  }
}

/**
 * A tarefa do lado do worker, como bookIndexJob.
 *
 * Valida o identificador externo da mensagem, envia o comprovante e registra o
 * resultado para observabilidade do worker.
 */
export function loanReceiptJob(sender: EmailSender | null = emailSender): Job<LoanReceiptTask> {
  return {
    stream: LOAN_RECEIPT_STREAM,
    async handle(task) {
      if (typeof task?.loanId !== "number" || !Number.isInteger(task.loanId)) {
        throw new Error("Tarefa sem o id do empréstimo");
      }
      const outcome = await sendLoanReceipt(task.loanId, sender);
      console.log(`Comprovante do empréstimo ${task.loanId}: ${outcome}`);
    },
  };
}
