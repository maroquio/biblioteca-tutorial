
import { afterAll, expect, test } from "bun:test";
import { api, testCopy } from "#tests/api";
import { testReader } from "#tests/reader-fixtures";
import {
  createMemorySender,
  emailSender,
  type MemorySender,
} from "../../../infrastructure/email";
import { sql } from "../../../infrastructure/postgres";
import { prepareGroups, workOnce } from "../../../infrastructure/queue";
import { createRedis } from "../../../infrastructure/redis";
import { inTransaction } from "../../../infrastructure/transaction";
import type { EmailSender } from "../../../shared/EmailSender";
import { circulationDependencies } from "./dependencies";
import {
  loanReceiptJob,
  scheduleLoanReceipt,
  sendLoanReceipt,
} from "./loanReceiptJob";
import { brazilianDate } from "./receiptEmail";
import { RegisterLoan } from "../features/register-loan/RegisterLoan";

/*
 * Testes de aceite da atividade.
 */

const queue = createRedis(
  process.env.TEST_QUEUE_URL ?? "redis://fila:6379",
);

afterAll(() => queue.close());

const workerOptions = {
  client: queue,
  consumer: "teste",
  blockMs: null,
  retryAfterMs: 300,
  maxDeliveries: 2,
};

/** Um provedor de e-mail fora do ar. */
const failing: EmailSender = {
  async send() {
    throw new Error("provedor de e-mail fora do ar");
  },
};

/** Cria um empréstimo sem passar pela rota. */
async function newLoan() {
  const reader = await testReader();
  const copy = await testCopy();

  const loan = await inTransaction(
    tx =>
      new RegisterLoan(
        ...circulationDependencies(tx),
      ).execute(reader.id, copy.id),
  );

  return { reader, loan };
}

async function receiptSentAt(
  loanId: number,
): Promise<Date | null> {
  const [row] = await sql`
    SELECT comprovante_enviado_em AS "sentAt"
    FROM emprestimos
    WHERE id = ${loanId}
  `;

  return row.sentAt;
}

const sentTo = (
  sender: MemorySender,
  address: string,
) => sender.sent.filter(email => email.to === address);

/** 1. O stream pertence à Circulação. */
test("o stream dos comprovantes pertence à Circulação", () => {
  expect(loanReceiptJob(null).stream).toBe(
    `${process.env.REDIS_PREFIX ?? "biblioteca"}:circulacao:fila:comprovantes`,
  );
});

/** 2. API sem fila: envio imediato. */
test(
  "UC19 API: sem fila, o comprovante sai na hora, para o e-mail do leitor",
  async () => {
    const reader = await testReader();
    const copy = await testCopy();

    const response = await api(
      "POST",
      "/emprestimos",
      {
        leitorId: reader.id,
        exemplarId: copy.id,
      },
    );

    expect(response.status).toBe(201);

    const loan = await response.json();

    const received = sentTo(
      emailSender as MemorySender,
      reader.email,
    );

    expect(received).toHaveLength(1);

    expect(received[0]).toMatchObject({
      toName: reader.nome,
      subject: `Comprovante de empréstimo: ${loan.livroTitulo}`,
    });

    expect(received[0]!.text).toContain(
      `exemplar ${loan.numeroRegistro}`,
    );

    expect(received[0]!.text).toContain(
      `Devolva até ${brazilianDate(loan.dataPrevistaDevolucao)}`,
    );

    expect(await receiptSentAt(loan.id)).not.toBeNull();
  },
);

/** 3. Com fila: somente o id é publicado. */
test(
  "UC19: com fila, a mensagem leva só o id do empréstimo, e o worker manda o comprovante",
  async () => {
    const { reader, loan } = await newLoan();

    const sender = createMemorySender();
    const job = loanReceiptJob(sender);

    await prepareGroups([job], queue);

    await scheduleLoanReceipt(loan.id, {
      client: queue,
      sender,
    });

    expect(sender.sent).toHaveLength(0);

    const [last] = await queue.send(
      "XREVRANGE",
      [job.stream, "+", "-", "COUNT", "1"],
    ) as [string, string[]][];

    const fields = last![1];

    expect(
      JSON.parse(fields[fields.indexOf("dados") + 1]!),
    ).toEqual({
      loanId: loan.id,
    });

    await workOnce([job], workerOptions);

    expect(sentTo(sender, reader.email)).toHaveLength(1);

    expect(await receiptSentAt(loan.id)).not.toBeNull();
  },
);

/** 4. A mesma mensagem não pode gerar dois e-mails. */
test(
  "a mesma mensagem entregue duas vezes manda um e-mail só",
  async () => {
    const { reader, loan } = await newLoan();

    const sender = createMemorySender();
    const job = loanReceiptJob(sender);

    await job.handle({ loanId: loan.id });
    await job.handle({ loanId: loan.id });

    expect(sentTo(sender, reader.email)).toHaveLength(1);

    expect(
      await sendLoanReceipt(loan.id, sender),
    ).toBe("já enviado");
  },
);

/** 5. O e-mail atual deve ser utilizado. */
test(
  "o leitor trocou de e-mail antes do envio: o comprovante vai para o endereço atual",
  async () => {
    const { reader, loan } = await newLoan();

    const sender = createMemorySender();
    const job = loanReceiptJob(sender);

    await prepareGroups([job], queue);

    await scheduleLoanReceipt(loan.id, {
      client: queue,
      sender,
    });

    const newEmail = `${crypto.randomUUID()}@exemplo.com`;

    const update = await api(
      "PUT",
      `/leitores/${reader.id}`,
      {
        nome: reader.nome,
        cpf: reader.cpf,
        email: newEmail,
        telefone: reader.telefone,
      },
    );

    expect(update.status).toBe(200);

    await workOnce([job], workerOptions);

    expect(sentTo(sender, reader.email)).toHaveLength(0);
    expect(sentTo(sender, newEmail)).toHaveLength(1);
  },
);

/** 6. Uma falha deve permitir uma nova tentativa. */
test(
  "se o provedor falha, a tarefa lança e o comprovante não fica marcado; a nova tentativa envia",
  async () => {
    const { reader, loan } = await newLoan();

    await expect(
      loanReceiptJob(failing).handle({
        loanId: loan.id,
      }),
    ).rejects.toThrow("provedor de e-mail fora do ar");

    expect(await receiptSentAt(loan.id)).toBeNull();

    const sender = createMemorySender();

    await loanReceiptJob(sender).handle({
      loanId: loan.id,
    });

    expect(sentTo(sender, reader.email)).toHaveLength(1);

    expect(await receiptSentAt(loan.id)).not.toBeNull();
  },
);

/** 7. A falha síncrona não invalida o empréstimo. */
test(
  "sem fila, o comprovante sai na hora; se o provedor falha, pedir o comprovante não lança",
  async () => {
    const { reader, loan } = await newLoan();

    await scheduleLoanReceipt(loan.id, {
      client: null,
      sender: failing,
    });

    expect(await receiptSentAt(loan.id)).toBeNull();

    const sender = createMemorySender();

    await scheduleLoanReceipt(loan.id, {
      client: null,
      sender,
    });

    expect(sentTo(sender, reader.email)).toHaveLength(1);
  },
);

/** 8. Mensagens inválidas e empréstimos inexistentes. */
test(
  "empréstimo inexistente não manda nada nem lança; mensagem sem o id falha",
  async () => {
    const sender = createMemorySender();

    expect(
      await sendLoanReceipt(2147483647, sender),
    ).toBe("empréstimo não encontrado");

    await loanReceiptJob(sender).handle({
      loanId: 2147483647,
    });

    await expect(
      loanReceiptJob(sender).handle({
        loanId: "7",
      } as never),
    ).rejects.toThrow("sem o id do empréstimo");

    await expect(
      loanReceiptJob(sender).handle(null as never),
    ).rejects.toThrow("sem o id do empréstimo");

    expect(sender.sent).toHaveLength(0);
  },
);

/** 9. Sem remetente, nada deve acontecer. */
test(
  "sem remetente configurado, nada é enviado nem marcado",
  async () => {
    const { loan } = await newLoan();

    expect(
      await sendLoanReceipt(loan.id, null),
    ).toBe("sem remetente");

    await loanReceiptJob(null).handle({
      loanId: loan.id,
    });

    expect(await receiptSentAt(loan.id)).toBeNull();
  },
);
