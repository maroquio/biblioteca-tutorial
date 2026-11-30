import type { RedisClient } from "bun";
import { PostgresCirculationLookup } from "../../../integration/PostgresCirculationLookup";
import { emailSender } from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { enqueue, queue, type Job } from "../../../infrastructure/queue";
import { redisKey } from "../../../infrastructure/redis";
import type { EmailSender } from "../../../shared/EmailSender";
import { receiptEmail } from "./receiptEmail";

/** A mensagem leva só o id do empréstimo: o resto, o worker lê na hora de enviar. */
export type LoanReceiptTask = { loanId: number };

export type ReceiptOutcome = "enviado" | "já enviado" | "empréstimo não encontrado" | "sem remetente";

const STREAM = redisKey("circulacao", "fila", "comprovantes");

function isoDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

export async function sendLoanReceipt(loanId: number, sender: EmailSender | null = emailSender): Promise<ReceiptOutcome> {
  if (!sender) return "sem remetente";

  // AJUSTE: confira data_emprestimo e data_prevista_devolucao no schema.ts
  const [loan] = await sql`
    SELECT leitor_id AS "readerId", exemplar_id AS "copyId",
           data_emprestimo AS "loanedOn", data_prevista_devolucao AS "dueOn",
           comprovante_enviado_em AS "sentAt"
    FROM emprestimos WHERE id = ${loanId}`;
  if (!loan) return "empréstimo não encontrado";
  if (loan.sentAt) return "já enviado";

  const lookup = new PostgresCirculationLookup(sql);
  const [reader, copy] = await Promise.all([lookup.reader(loan.readerId), lookup.copy(loan.copyId)]);
  if (!reader || !copy) return "empréstimo não encontrado";

  const claimed = await sql`
    UPDATE emprestimos SET comprovante_enviado_em = now()
    WHERE id = ${loanId} AND comprovante_enviado_em IS NULL
    RETURNING id`;
  if (claimed.length === 0) return "já enviado";

  try {
    await sender.send(receiptEmail({
      loanId,
      readerName: reader.name,
      readerEmail: reader.email,
      bookTitle: copy.bookTitle,
      registrationNumber: copy.registrationNumber,
      loanedOn: isoDate(loan.loanedOn),
      dueOn: isoDate(loan.dueOn),
    }));
  } catch (error) {
    await sql`UPDATE emprestimos SET comprovante_enviado_em = NULL WHERE id = ${loanId}`;
    throw error;
  }
  return "enviado";
}

export async function scheduleLoanReceipt(
  loanId: number,
  { client = queue, sender = emailSender }: { client?: RedisClient | null; sender?: EmailSender | null } = {},
): Promise<void> {
  const published = await enqueue(STREAM, { loanId }, client);
  if (published !== null) return;

  try {
    await sendLoanReceipt(loanId, sender);
  } catch (error) {
    console.warn(`Comprovante do empréstimo ${loanId} não enviado: ${error instanceof Error ? error.message : error}`);
  }
}

export function loanReceiptJob(sender: EmailSender | null = emailSender): Job<LoanReceiptTask> {
  return {
    stream: STREAM,
    async handle(task) {
      if (!task || !Number.isInteger(task.loanId)) throw new Error("Mensagem de comprovante sem o id do empréstimo");
      const outcome = await sendLoanReceipt(task.loanId, sender);
      console.log(`Comprovante do empréstimo ${task.loanId}: ${outcome}`);
    },
  };
}