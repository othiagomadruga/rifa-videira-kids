import { describe, expect, it } from "vitest";
import {
  BOM_UTF8,
  COLUNAS_COMPRADORES,
  ROTAS,
  agruparCompradores,
  cabecalhosDosCompradores,
  compradorPedidoSchema,
  consultaCompradoresSchema,
  extrairContatoComprador,
  formatarTelefoneBr,
  itemPedidoSchema,
  montarCsvCompradores,
  normalizarNomeComprador,
  normalizarTelefoneE164,
  numeroWhatsApp,
  type PedidoDoComprador,
} from ".";

// Dados fictícios (nenhum dado real).
const pedido = (extra: Partial<PedidoDoComprador>): PedidoDoComprador => ({
  nome: "Maria Teste",
  telefone: "+5511987654321",
  status: "approved",
  qtd_bilhetes: 2,
  total_centavos: 2000,
  celula_nome: "Célula Alfa",
  reservado_em: "2026-11-23T13:05:00.000Z",
  aprovado_em: "2026-11-23T13:05:00.000Z",
  ...extra,
});

describe("RIFA-076 (D36): contato do comprador", () => {
  it("normaliza o nome: espaços juntados, controle tirado, corte em 120, vazio vira null", () => {
    expect(normalizarNomeComprador("  Maria \n  Teste\t ")).toBe("Maria Teste");
    expect(normalizarNomeComprador("   ")).toBeNull();
    expect(normalizarNomeComprador(null)).toBeNull();
    expect(normalizarNomeComprador("a".repeat(300))).toHaveLength(120);
  });

  it("normaliza o telefone para E.164; fora do formato, null", () => {
    expect(normalizarTelefoneE164("+55 (11) 98765-4321")).toBe(
      "+5511987654321",
    );
    expect(normalizarTelefoneE164("11987654321")).toBeNull();
    expect(normalizarTelefoneE164("+0123")).toBeNull();
    expect(normalizarTelefoneE164(undefined)).toBeNull();
  });

  it("extrai só nome e telefone do buyer", () => {
    expect(
      extrairContatoComprador({
        buyer: {
          name: "Maria Teste",
          phone: "+5511987654321",
          email: "x@example.com",
          document: "000",
          date_of_birth: null,
          address: null,
        },
      }),
    ).toEqual({ nome: "Maria Teste", telefone: "+5511987654321" });
  });

  it("o item do pedido aceita o comprador (admin) e a ausência (os outros papéis)", () => {
    expect(
      compradorPedidoSchema.parse({ nome: null, telefone: "+5511987654321" }),
    ).toEqual({ nome: null, telefone: "+5511987654321" });
    expect(
      compradorPedidoSchema.safeParse({ nome: "x", telefone: "1198765" })
        .success,
    ).toBe(false);
    const base = {
      id: "PED1",
      status: "approved",
      qtd_bilhetes: 1,
      total_centavos: 1000,
      affiliate_id: null,
      celula_id: null,
      celula_nome: null,
      ddd: "11",
      criado_em: null,
      aprovado_em: "2026-11-23T13:05:00.000Z",
      expirado_em: null,
      registrado_em: "2026-11-23T13:05:00.000Z",
      atualizado_em: "2026-11-23T13:05:00.000Z",
      suspeito: false,
      desconsiderado: null,
      origem: "webhook",
    };
    expect("comprador" in itemPedidoSchema.parse(base)).toBe(false);
    expect(
      itemPedidoSchema.parse({
        ...base,
        comprador: { nome: "Maria", telefone: null },
      }).comprador,
    ).toEqual({ nome: "Maria", telefone: null });
  });

  it("a rota da exportação é GET, só admin, em CSV", () => {
    expect(ROTAS.exportarCompradores).toMatchObject({
      metodo: "GET",
      caminho: "/api/admin/pedidos/compradores",
      grupo: "coordenacao",
      papeis: ["admin"],
    });
    expect(consultaCompradoresSchema.parse({ so_pagou: "true" })).toEqual({
      so_pagou: true,
    });
    expect(consultaCompradoresSchema.safeParse({ so_pagou: "1" }).success).toBe(
      false,
    );
  });
});

describe("RIFA-076 (D36): planilha de compradores", () => {
  it("telefone legível no Brasil e link do WhatsApp", () => {
    expect(formatarTelefoneBr("+5511987654321")).toBe("(11) 98765-4321");
    expect(formatarTelefoneBr("+559133334444")).toBe("(91) 3333-4444");
    expect(formatarTelefoneBr("+14155550100")).toBe("+14155550100");
    expect(formatarTelefoneBr(null)).toBe("");
    expect(numeroWhatsApp("+5511987654321")).toBe("5511987654321");
    expect(numeroWhatsApp(null)).toBeNull();
  });

  it("junta pelo telefone; sem telefone, pelo nome (sem acento e maiúsculas); sem os dois, fica de fora", () => {
    const linhas = agruparCompradores([
      pedido({ reservado_em: "2026-11-23T10:00:00.000Z" }),
      pedido({
        nome: "Maria T.",
        status: "in_process",
        qtd_bilhetes: 3,
        total_centavos: 3000,
        celula_nome: "Célula Beta",
        reservado_em: "2026-11-24T10:00:00.000Z",
      }),
      pedido({ nome: "João Sem Fone", telefone: null, status: "expired" }),
      pedido({ nome: "joao  sem fone", telefone: null, status: "expired" }),
      pedido({ nome: null, telefone: null }),
    ]);
    expect(linhas).toEqual([
      {
        nome: "João Sem Fone",
        telefone: null,
        celulas: ["Célula Alfa"],
        pedidos: 2,
        bilhetes: 4,
        pago_centavos: 0,
        primeira: "2026-11-23T13:05:00.000Z",
        ultima: "2026-11-23T13:05:00.000Z",
        pagou: false,
        semana: "",
      },
      {
        // O nome do pedido mais recente; a reserva pendente não soma (quem pagou sai só com o pago).
        nome: "Maria T.",
        telefone: "+5511987654321",
        celulas: ["Célula Alfa"],
        pedidos: 1,
        bilhetes: 2,
        pago_centavos: 2000,
        primeira: "2026-11-23T13:05:00.000Z",
        ultima: "2026-11-23T13:05:00.000Z",
        pagou: true,
        semana: "",
      },
    ]);
    expect(
      agruparCompradores(
        [pedido({}), pedido({ telefone: "+5591988887777", status: "expired" })],
        { soPagou: true },
      ).map((linha) => linha.telefone),
    ).toEqual(["+5511987654321"]);
  });

  it("quem pagou: só os pedidos pagos contam, e as datas são as do pagamento (como o ranking)", () => {
    const linhas = agruparCompradores([
      // Reservou na semana 1 e não pagou (expirou), noutra célula.
      pedido({
        status: "expired",
        qtd_bilhetes: 10,
        total_centavos: 25000,
        celula_nome: "Célula Beta",
        reservado_em: "2026-11-25T12:00:00.000Z",
        aprovado_em: null,
      }),
      // Reservou na semana 1 e pagou só na semana 2.
      pedido({
        qtd_bilhetes: 4,
        total_centavos: 10000,
        celula_nome: "Casa Divina",
        reservado_em: "2026-11-29T12:00:00.000Z",
        aprovado_em: "2026-12-01T12:00:00.000Z",
      }),
      // Pagou de novo na semana 2.
      pedido({
        qtd_bilhetes: 2,
        total_centavos: 5000,
        celula_nome: "Casa Divina",
        reservado_em: "2026-12-03T12:00:00.000Z",
        aprovado_em: "2026-12-03T12:05:00.000Z",
      }),
      // Reserva pendente depois, ainda sem pagar.
      pedido({
        status: "in_process",
        qtd_bilhetes: 6,
        total_centavos: 15000,
        reservado_em: "2026-12-05T12:00:00.000Z",
        aprovado_em: null,
      }),
    ]);
    expect(linhas).toEqual([
      {
        nome: "Maria Teste",
        telefone: "+5511987654321",
        celulas: ["Casa Divina"],
        pedidos: 2,
        bilhetes: 6,
        pago_centavos: 15000,
        primeira: "2026-12-01T12:00:00.000Z",
        ultima: "2026-12-03T12:05:00.000Z",
        pagou: true,
        semana: "",
      },
    ]);
  });

  it("quem só reservou continua com as reservas e a data da reserva", () => {
    expect(
      agruparCompradores([
        pedido({
          status: "in_process",
          qtd_bilhetes: 3,
          reservado_em: "2026-11-24T10:00:00.000Z",
          aprovado_em: null,
        }),
        pedido({
          status: "expired",
          qtd_bilhetes: 1,
          celula_nome: "Célula Beta",
          reservado_em: "2026-11-26T10:00:00.000Z",
          aprovado_em: null,
        }),
      ]),
    ).toEqual([
      {
        nome: "Maria Teste",
        telefone: "+5511987654321",
        celulas: ["Célula Alfa", "Célula Beta"],
        pedidos: 2,
        bilhetes: 4,
        pago_centavos: 0,
        primeira: "2026-11-24T10:00:00.000Z",
        ultima: "2026-11-26T10:00:00.000Z",
        pagou: false,
        semana: "",
      },
    ]);
  });

  it("com o calendário: uma linha por comprador em cada semana, pela data do pagamento (o caso da Casa Divina)", () => {
    // Semanas de 7 dias a partir de 23/11, no fuso de Belém (UTC−3).
    const calendario = {
      fuso: "America/Belem",
      data_inicio: "2026-11-23",
      periodos: [
        { nome: "Período 1", dias: 7 },
        { nome: "Período 2", dias: 7 },
        { nome: "Período 3", dias: 7 },
      ],
    };
    const julia = { nome: "Julia Teste", telefone: "+5511900000001" };
    const anderson = { nome: "Anderson Teste", telefone: "+5511900000002" };
    const compra = (
      quem: typeof julia,
      bilhetes: number,
      aprovado_em: string,
    ) =>
      pedido({
        ...quem,
        celula_nome: "Casa Divina",
        qtd_bilhetes: bilhetes,
        total_centavos: bilhetes * 1800,
        reservado_em: aprovado_em,
        aprovado_em,
      });
    const linhas = agruparCompradores(
      [
        compra(julia, 64, "2026-11-30T13:59:00.000Z"),
        compra(julia, 56, "2026-12-10T12:26:00.000Z"),
        compra(anderson, 10, "2026-12-06T16:14:00.000Z"),
        compra(anderson, 10, "2026-12-11T12:01:00.000Z"),
        // Domingo 06/12 às 23h30 em Belém (já 07/12 em UTC): ainda é o Período 2.
        compra(anderson, 1, "2026-12-07T02:30:00.000Z"),
        // Reserva da semana 3 que expirou: não vira linha de quem pagou nem soma bilhete.
        pedido({
          ...julia,
          status: "expired",
          qtd_bilhetes: 30,
          reservado_em: "2026-12-12T12:00:00.000Z",
          aprovado_em: null,
        }),
      ],
      { soPagou: true, calendario },
    );
    expect(
      linhas.map((linha) => [linha.nome, linha.semana, linha.bilhetes]),
    ).toEqual([
      ["Anderson Teste", "Período 2", 11],
      ["Anderson Teste", "Período 3", 10],
      ["Julia Teste", "Período 2", 64],
      ["Julia Teste", "Período 3", 56],
    ]);
    // Somar a planilha por semana dá o ranking da semana.
    const daSemana = (semana: string) =>
      linhas
        .filter((linha) => linha.semana === semana)
        .reduce((soma, linha) => soma + linha.bilhetes, 0);
    expect([daSemana("Período 2"), daSemana("Período 3")]).toEqual([75, 66]);
    // Fora das datas.
    expect(
      agruparCompradores(
        [
          pedido({ aprovado_em: "2026-11-20T12:00:00.000Z" }),
          pedido({ aprovado_em: "2026-12-20T12:00:00.000Z" }),
        ],
        { calendario },
      ).map((linha) => linha.semana),
    ).toEqual(["Antes do início", "Depois do fim"]);
  });

  it("o CSV: BOM, ';', CRLF, telefone legível, R$ com vírgula, data no fuso e proteção contra fórmula", () => {
    const csv = montarCsvCompradores(
      agruparCompradores([
        pedido({ total_centavos: 123456 }),
        pedido({ nome: "=HYPERLINK(1)", telefone: null, status: "in_process" }),
      ]),
      "America/Sao_Paulo",
    );
    expect(csv.startsWith(BOM_UTF8)).toBe(true);
    expect(csv.slice(1).split("\r\n")).toEqual([
      COLUNAS_COMPRADORES.join(";"),
      "'=HYPERLINK(1);;Célula Alfa;1;2;0,00;23/11/2026 10:05;23/11/2026 10:05;Só reservou;",
      "Maria Teste;(11) 98765-4321;Célula Alfa;1;2;1234,56;23/11/2026 10:05;23/11/2026 10:05;Pagou;",
      "",
    ]);
    expect(cabecalhosDosCompradores("2026-11-23")).toEqual({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition":
        'attachment; filename="rifa-videira-kids-compradores-2026-11-23.csv"',
      "Cache-Control": "no-store",
    });
  });
});
