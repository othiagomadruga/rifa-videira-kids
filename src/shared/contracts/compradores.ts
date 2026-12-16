/**
 * Compradores, só para o admin (RIFA-076, D36): o nome e o telefone de quem reservou ou comprou, e a planilha
 * "Exportar compradores" (GET /api/admin/pedidos/compradores, em CSV com BOM e ";", que abre direto no Excel em
 * pt-BR). Regras puras, sem zod, para o Worker e o site.
 *
 * Uma linha por comprador: os pedidos da campanha ativa (sem os desconsiderados pelo admin, D20) juntados pelo
 * telefone; sem telefone, pelo nome (sem diferenciar maiúsculas, acentos e espaços); sem os dois, o pedido fica de
 * fora (não há quem agradecer).
 */
import { calcularCalendario, hojeNoFuso } from "./calendario";
import {
  celulaCsv,
  formatarCentavosCsv,
  formatarInteiroCsv,
  BOM_UTF8,
  FIM_DE_LINHA_CSV_RELATORIO,
  PREFIXO_ARQUIVO_RELATORIO,
  SEPARADOR_CSV_RELATORIO,
  TIPO_CONTEUDO_CSV,
} from "./relatorio";

/** As colunas da planilha, na ordem. */
export const COLUNAS_COMPRADORES = [
  "Nome",
  "Telefone",
  "Célula(s)",
  "Qtd. de pedidos",
  "Qtd. de bilhetes",
  "Total pago (R$)",
  "Primeira compra",
  "Última compra",
  "Situação",
  "Semana",
] as const;

/** A semana (período) de uma compra fora das datas da campanha. */
export const SEMANA_FORA_DA_CAMPANHA = {
  antes: "Antes do início",
  depois: "Depois do fim",
} as const;

/** O que a planilha precisa da campanha para dar a semana de cada compra. */
export interface CalendarioDosCompradores {
  fuso: string;
  data_inicio: string;
  /** Os períodos na ordem (o nome é o que sai na coluna Semana). */
  periodos: readonly { nome: string; dias: number }[];
}

/** Situação do comprador: pagou ao menos um pedido, ou só reservou (pendentes ou expirados). */
export const SITUACAO_COMPRADOR = {
  pagou: "Pagou",
  so_reservou: "Só reservou",
} as const;

/**
 * Telefone legível no Brasil: "+5511987654321" → "(11) 98765-4321"; "+559133334444" → "(91) 3333-4444". Fora do
 * Brasil (ou um número brasileiro fora do padrão), o E.164 como veio. null → "".
 */
export function formatarTelefoneBr(telefone: string | null): string {
  if (telefone === null) return "";
  const brasil = /^\+55([1-9]{2})(\d{4,5})(\d{4})$/.exec(telefone);
  return brasil ? `(${brasil[1]}) ${brasil[2]}-${brasil[3]}` : telefone;
}

/** O número para o link `https://wa.me/<numero>` (só algarismos, com o país); null sem telefone. */
export function numeroWhatsApp(telefone: string | null): string | null {
  if (telefone === null) return null;
  const digitos = telefone.replace(/\D/g, "");
  return digitos.length >= 8 ? digitos : null;
}

/** A chave do nome para juntar compradores sem telefone: sem acento, sem maiúsculas, espaços juntados. */
export function chaveDoNome(nome: string): string {
  return nome
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Um pedido como a exportação o lê (a campanha ativa, sem desconsiderados). */
export interface PedidoDoComprador {
  nome: string | null;
  telefone: string | null;
  status: "in_process" | "approved" | "expired";
  qtd_bilhetes: number;
  total_centavos: number;
  celula_nome: string | null;
  /** Quando foi reservado (criado_em; sem ele, registrado_em), instante ISO UTC. */
  reservado_em: string;
  /** Quando foi pago (instante ISO UTC); null se não foi pago. É a data que o ranking usa. */
  aprovado_em: string | null;
}

export interface LinhaComprador {
  nome: string;
  telefone: string | null;
  celulas: string[];
  pedidos: number;
  bilhetes: number;
  /** Só os pedidos pagos (approved). */
  pago_centavos: number;
  primeira: string;
  ultima: string;
  pagou: boolean;
  /** O período (semana) das compras da linha; "" sem calendário. */
  semana: string;
}

/** Pedidos, bilhetes, células e datas de um conjunto de pedidos do comprador. */
interface Soma {
  celulas: string[];
  pedidos: number;
  bilhetes: number;
  primeira: string;
  ultima: string;
}

function somarPedido(
  soma: Soma | null,
  celula: string | null,
  bilhetes: number,
  data: string,
): Soma {
  if (soma === null)
    return {
      celulas: celula === null ? [] : [celula],
      pedidos: 1,
      bilhetes,
      primeira: data,
      ultima: data,
    };
  if (celula !== null && !soma.celulas.includes(celula))
    soma.celulas.push(celula);
  soma.pedidos += 1;
  soma.bilhetes += bilhetes;
  if (data < soma.primeira) soma.primeira = data;
  if (data > soma.ultima) soma.ultima = data;
  return soma;
}

/**
 * A semana de cada data: o nome do período que contém o dia local (no fuso da campanha), como o ranking; fora das
 * datas, "Antes do início" ou "Depois do fim". Devolve também a ordem (para ordenar as linhas).
 */
function semanaDoInstante(
  calendario: CalendarioDosCompradores | undefined,
): (instante: string) => { nome: string; ordem: number } {
  if (calendario === undefined) return () => ({ nome: "", ordem: 0 });
  const { periodos } = calcularCalendario(
    calendario.data_inicio,
    calendario.periodos,
  );
  return (instante) => {
    const dia = hojeNoFuso(calendario.fuso, new Date(instante));
    if (dia < periodos[0].data_inicio)
      return { nome: SEMANA_FORA_DA_CAMPANHA.antes, ordem: 0 };
    const indice = periodos.findIndex((periodo) => dia <= periodo.data_fim);
    if (indice === -1)
      return {
        nome: SEMANA_FORA_DA_CAMPANHA.depois,
        ordem: periodos.length + 1,
      };
    return { nome: calendario.periodos[indice].nome, ordem: indice + 1 };
  };
}

/**
 * Junta os pedidos por comprador: pelo telefone; sem telefone, pelo nome. O nome da linha é o do pedido mais recente
 * que tem nome. Com `soPagou`, só as linhas com ao menos um pedido pago. Ordem: pelo nome (pt-BR), pelo telefone e
 * pela semana.
 *
 * Com o `calendario` da campanha (RIFA-098), a linha é do comprador EM CADA SEMANA: as compras de semanas diferentes
 * saem em linhas separadas, com a coluna Semana (a do pagamento; na reserva não paga, a da reserva), e somar a planilha
 * por semana dá o ranking daquela semana. As regras abaixo valem dentro de cada linha.
 *
 * Quem pagou ao menos um pedido sai SÓ com os pedidos pagos, como o ranking: a quantidade de pedidos e de bilhetes,
 * as células e as datas (primeira e última compra = quando foi PAGO, `aprovado_em`, o dia que o ranking usa para a
 * semana). Reserva pendente ou expirada de quem pagou não soma bilhete, não põe célula e não muda a data. Quem só
 * reservou sai com as reservas (pendentes e expiradas), com a data da reserva. O total pago é sempre só o pago.
 */
export function agruparCompradores(
  pedidos: readonly PedidoDoComprador[],
  opcoes: { soPagou?: boolean; calendario?: CalendarioDosCompradores } = {},
): LinhaComprador[] {
  const semanaDe = semanaDoInstante(opcoes.calendario);
  interface Grupo {
    semana: string;
    ordemSemana: number;
    nome: string;
    nomeEm: string;
    telefone: string | null;
    pagos: Soma | null;
    reservas: Soma | null;
    pago_centavos: number;
  }
  const grupos = new Map<string, Grupo>();
  for (const pedido of pedidos) {
    const chave =
      pedido.telefone !== null
        ? `t:${pedido.telefone}`
        : pedido.nome !== null && chaveDoNome(pedido.nome) !== ""
          ? `n:${chaveDoNome(pedido.nome)}`
          : null;
    if (chave === null) continue;
    const pago = pedido.status === "approved";
    const semana = semanaDe(
      pago ? (pedido.aprovado_em ?? pedido.reservado_em) : pedido.reservado_em,
    );
    const chaveDaLinha = `${chave}|${semana.ordem}`;
    let grupo = grupos.get(chaveDaLinha);
    if (!grupo) {
      grupo = {
        semana: semana.nome,
        ordemSemana: semana.ordem,
        nome: "",
        nomeEm: "",
        telefone: pedido.telefone,
        pagos: null,
        reservas: null,
        pago_centavos: 0,
      };
      grupos.set(chaveDaLinha, grupo);
    }
    if (
      pedido.nome !== null &&
      (grupo.nomeEm === "" || pedido.reservado_em > grupo.nomeEm)
    ) {
      grupo.nome = pedido.nome;
      grupo.nomeEm = pedido.reservado_em;
    }
    if (pago) {
      grupo.pagos = somarPedido(
        grupo.pagos,
        pedido.celula_nome,
        pedido.qtd_bilhetes,
        pedido.aprovado_em ?? pedido.reservado_em,
      );
      grupo.pago_centavos += pedido.total_centavos;
    } else {
      grupo.reservas = somarPedido(
        grupo.reservas,
        pedido.celula_nome,
        pedido.qtd_bilhetes,
        pedido.reservado_em,
      );
    }
  }
  const comparar = new Intl.Collator("pt-BR", { sensitivity: "base" });
  // O nome da linha é o mais recente do comprador em todas as semanas (o mesmo nome em todas as linhas dele).
  const nomes = new Map<string, { nome: string; em: string }>();
  for (const [chaveDaLinha, grupo] of grupos) {
    const chave = chaveDaLinha.slice(0, chaveDaLinha.lastIndexOf("|"));
    const atual = nomes.get(chave);
    if (grupo.nome !== "" && (!atual || grupo.nomeEm > atual.em))
      nomes.set(chave, { nome: grupo.nome, em: grupo.nomeEm });
  }
  return [...grupos]
    .map(([chaveDaLinha, grupo]) => ({
      ...grupo,
      nome:
        nomes.get(chaveDaLinha.slice(0, chaveDaLinha.lastIndexOf("|")))?.nome ??
        grupo.nome,
    }))
    .filter((grupo) => !opcoes.soPagou || grupo.pagos !== null)
    .map((grupo): LinhaComprador & { ordemSemana: number } => {
      // Toda chave nasce de um pedido: sem pago, há reserva.
      const soma = (grupo.pagos ?? grupo.reservas) as Soma;
      return {
        nome: grupo.nome,
        telefone: grupo.telefone,
        celulas: [...soma.celulas].sort(comparar.compare),
        pedidos: soma.pedidos,
        bilhetes: soma.bilhetes,
        pago_centavos: grupo.pago_centavos,
        primeira: soma.primeira,
        ultima: soma.ultima,
        pagou: grupo.pagos !== null,
        semana: grupo.semana,
        ordemSemana: grupo.ordemSemana,
      };
    })
    .sort(
      (a, b) =>
        comparar.compare(a.nome, b.nome) ||
        (a.telefone ?? "").localeCompare(b.telefone ?? "") ||
        a.ordemSemana - b.ordemSemana,
    )
    .map((linha): LinhaComprador => ({
      nome: linha.nome,
      telefone: linha.telefone,
      celulas: linha.celulas,
      pedidos: linha.pedidos,
      bilhetes: linha.bilhetes,
      pago_centavos: linha.pago_centavos,
      primeira: linha.primeira,
      ultima: linha.ultima,
      pagou: linha.pagou,
      semana: linha.semana,
    }));
}

/** "2026-11-23T13:05:00.000Z" → "23/11/2026 10:05" no fuso da campanha. */
export function formatarDataHoraCsv(instante: string, fuso: string): string {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: fuso,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(instante))
      .map((parte) => [parte.type, parte.value]),
  );
  return `${partes.day}/${partes.month}/${partes.year} ${partes.hour}:${partes.minute}`;
}

/** A planilha inteira (BOM, cabeçalho, uma linha por comprador; cada célula por celulaCsv, contra fórmula). */
export function montarCsvCompradores(
  linhas: readonly LinhaComprador[],
  fuso: string,
): string {
  const texto = [
    [...COLUNAS_COMPRADORES],
    ...linhas.map((linha) => [
      linha.nome,
      formatarTelefoneBr(linha.telefone),
      linha.celulas.join(", "),
      formatarInteiroCsv(linha.pedidos),
      formatarInteiroCsv(linha.bilhetes),
      formatarCentavosCsv(linha.pago_centavos),
      formatarDataHoraCsv(linha.primeira, fuso),
      formatarDataHoraCsv(linha.ultima, fuso),
      linha.pagou ? SITUACAO_COMPRADOR.pagou : SITUACAO_COMPRADOR.so_reservou,
      linha.semana,
    ]),
  ].map(
    (celulas) =>
      celulas.map(celulaCsv).join(SEPARADOR_CSV_RELATORIO) +
      FIM_DE_LINHA_CSV_RELATORIO,
  );
  return BOM_UTF8 + texto.join("");
}

/** `rifa-videira-kids-compradores-<AAAA-MM-DD>.csv` (a data de hoje no fuso da campanha). */
export function nomeDoArquivoCompradores(data: string): string {
  return `${PREFIXO_ARQUIVO_RELATORIO}-compradores-${data}.csv`;
}

/** Os cabeçalhos da resposta 200: CSV, anexo e no-store (dado pessoal nunca fica em cache). */
export function cabecalhosDosCompradores(data: string): {
  "Content-Type": typeof TIPO_CONTEUDO_CSV;
  "Content-Disposition": string;
  "Cache-Control": "no-store";
} {
  return {
    "Content-Type": TIPO_CONTEUDO_CSV,
    "Content-Disposition": `attachment; filename="${nomeDoArquivoCompradores(data)}"`,
    "Cache-Control": "no-store",
  };
}
