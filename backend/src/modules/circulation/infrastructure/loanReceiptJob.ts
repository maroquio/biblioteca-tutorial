
import type { RedisClient } from "bun";
import { emailSender } from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { enqueue, queue, type Job } from "../../../infrastructure/queue";
import { redisKey } from "../../../infrastructure/redis";
import type { EmailSender } from "../../../shared/EmailSender";
import { circulationDependencies } from "./dependencies";
import { receiptEmail, type ReceiptDetails } from "./receiptEmail";

export const LOAN_RECEIPT_STREAM = redisKey("circulacao", "fila", "comprovantes");

export type LoanReceiptTask = { loanId: number };

export type ReceiptOutcome =
  | "enviado"
  | "já enviado"
  | "empréstimo não encontrado"
  | "sem remetente";

async function findReceiptDetails(
  loanId: number,
): Promise<ReceiptDetails | "já enviado" | null> {
  const [loan] = await sql<{
    readerId: number;
    copyId: number;
    loanedOn: string;
    dueOn: string;
    sentAt: Date | null;
  }[]>`
    SELECT
      leitor_id AS "readerId",
      exemplar_id AS "copyId",
      data_emprestimo AS "loanedOn",
      data_prevista_devolucao AS "dueOn",
      comprovante_enviado_em AS "sentAt"
    FROM emprestimos
    WHERE id = ${loanId}
  `;

  if (!loan) return null;
  if (loan.sentAt) return "já enviado";

  const [, lookup] = circulationDependencies(sql);

  const [reader, copy] = await Promise.all([
    lookup.reader(loan.readerId),
    lookup.copy(loan.copyId),
  ]);

  if (!reader || !copy) return null;

  return {
    loanId,
    readerName: reader.name,
    readerEmail: reader.email,
    bookTitle: copy.bookTitle,
    registrationNumber: copy.registrationNumber,
    loanedOn: loan.loanedOn,
    dueOn: loan.dueOn,
  };
}

export async function sendLoanReceipt(
  loanId: number,
  sender: EmailSender | null = emailSender,
): Promise<ReceiptOutcome> {
  if (!sender) return "sem remetente";

  const details = await findReceiptDetails(loanId);

  if (!details) return "empréstimo não encontrado";
  if (details === "já enviado") return details;

  await sender.send(receiptEmail(details));

  await sql`
    UPDATE emprestimos
    SET comprovante_enviado_em = now()
    WHERE id = ${loanId}
  `;

  return "enviado";
}

export async function scheduleLoanReceipt(
  loanId: number,
  {
    client = queue,
    sender = emailSender,
  }: {
    client?: RedisClient | null;
    sender?: EmailSender | null;
  } = {},
): Promise<void> {
  const task: LoanReceiptTask = { loanId };

  if (await enqueue(LOAN_RECEIPT_STREAM, task, client)) return;

  try {
    await sendLoanReceipt(loanId, sender);
  } catch (error) {
    console.warn(
      `Comprovante do empréstimo ${loanId} não enviado:`,
      (error as Error).message,
    );
  }
}

export function loanReceiptJob(
  sender: EmailSender | null = emailSender,
): Job<LoanReceiptTask> {
  return {
    stream: LOAN_RECEIPT_STREAM,
    async handle(task) {
      if (!Number.isInteger(task?.loanId)) {
        throw new Error("Tarefa de comprovante sem o id do empréstimo");
      }

      const outcome = await sendLoanReceipt(task.loanId, sender);

      console.log(`Comprovante do empréstimo ${task.loanId}: ${outcome}`);
    },
  };
}
