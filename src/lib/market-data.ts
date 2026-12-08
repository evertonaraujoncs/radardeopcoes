export function parseOptionTickers(xml: string) {
  return [...new Set([...xml.matchAll(/\/opcoes\/bovespa\/([A-Z]{4}\d{1,2})(?:<|\/|\?|$)/g)].flatMap(match => match[1] ? [match[1]] : []))].sort();
}

export function rankLiquidTargets(payload: unknown, available: string[]) {
  const stocks = (payload as { stocks?: unknown[] } | null)?.stocks;
  if (!Array.isArray(stocks)) throw new Error("Ranking de liquidez indisponível na fonte.");
  const allowed = new Set(available);
  const ranked = new Map<string, number>();
  for (const item of stocks) {
    const row = item as { stock?: string; close?: number; volume?: number } | null;
    if (!row || !row.stock || !allowed.has(row.stock) || typeof row.close !== "number" || typeof row.volume !== "number" || !Number.isFinite(row.close) || !Number.isFinite(row.volume) || row.close <= 0 || row.volume <= 0) continue;
    ranked.set(row.stock, row.close * row.volume);
  }
  const tickers = [...ranked].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([ticker]) => ticker);
  if (tickers.length < 20) throw new Error("A fonte não forneceu volume válido para 20 ativos com opções. Tente novamente ou selecione um ticker.");
  return tickers;
}

export function selectedTargets(available: string[], selection: string, liquid: string[] = []) {
  if (selection === "top20") return [...new Set(liquid)].filter(ticker => available.includes(ticker)).slice(0, 20);
  return selection === "all" ? [...available] : available.filter(ticker => ticker === selection);
}

export function parseYahooNews(payload: unknown, ticker: string) {
  const news = (payload as { news?: unknown[] } | null)?.news;
  if (!Array.isArray(news)) return [];
  return news.flatMap(item => {
    const row = item as { title?: string; link?: string; publisher?: string; providerPublishTime?: number; relatedTickers?: string[] } | null;
    if (!row || typeof row.title !== "string" || typeof row.link !== "string" || !row.link.startsWith("https://") || !row.relatedTickers?.includes(`${ticker}.SA`) || !Number.isFinite(row.providerPublishTime)) return [];
    return [{ ticker, titulo: row.title, url: row.link, fonte: `Yahoo Finance · ${row.publisher ?? "Yahoo"}`, publicado_em: new Date(Number(row.providerPublishTime) * 1000).toISOString(), sentimento: null }];
  });
}

export function parseYahooEvents(calendar: unknown, ticker: string) {
  const data = calendar as { earnings?: { earningsDate?: { raw?: number }[] }; exDividendDate?: { raw?: number }; dividendDate?: { raw?: number } } | null;
  const entries = [
    ...(data?.earnings?.earningsDate ?? []).map(date => ({ date: date.raw, tipo: "resultados", descricao: "Data estimada de resultados · Yahoo Finance" })),
    { date: data?.exDividendDate?.raw, tipo: "data_ex_dividendo", descricao: "Data ex-dividendo · Yahoo Finance" },
    { date: data?.dividendDate?.raw, tipo: "pagamento_dividendo", descricao: "Pagamento de dividendos · Yahoo Finance" },
  ];
  return entries.flatMap(entry => typeof entry.date === "number" && Number.isFinite(entry.date) && entry.date > 0 ? [{ ticker, tipo: entry.tipo, descricao: entry.descricao, data: new Date(entry.date * 1000).toISOString().slice(0, 10) }] : []);
}

const ENTIDADES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
function limparXml(texto: string) {
  return texto.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1").replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (m) => ENTIDADES[m] ?? m).trim();
}
function tagXml(bloco: string, tag: string) {
  const m = bloco.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? limparXml(m[1]!) : "";
}

/** Notícias do Google News (RSS público, em português) para o ticker; sem chave nem login. */
export function parseGoogleNewsRss(xml: string, ticker: string, limite = 15) {
  if (typeof xml !== "string" || !xml.includes("<item")) return [];
  const itens = xml.split("<item>").slice(1).map(b => b.split("</item>")[0] ?? "");
  const vistos = new Set<string>();
  return itens.flatMap(bloco => {
    const url = tagXml(bloco, "link");
    const publicado = Date.parse(tagXml(bloco, "pubDate"));
    const fonte = tagXml(bloco, "source");
    let titulo = tagXml(bloco, "title");
    if (fonte && titulo.endsWith(` - ${fonte}`)) titulo = titulo.slice(0, -(fonte.length + 3)).trim();
    if (!titulo || !url.startsWith("https://") || !Number.isFinite(publicado) || vistos.has(url)) return [];
    vistos.add(url);
    return [{ ticker, titulo, url, fonte: `Google Notícias · ${fonte || "fonte não informada"}`, publicado_em: new Date(publicado).toISOString(), sentimento: null }];
  }).slice(0, limite);
}

/** Proventos da brapi.dev (data-com, pagamento, valor) e eventos de data-com futura. */
export function parseBrapiDividendos(payload: unknown, ticker: string, hoje: string) {
  const lista = (payload as { results?: { dividendsData?: { cashDividends?: unknown[] } }[] } | null)?.results?.[0]?.dividendsData?.cashDividends;
  if (!Array.isArray(lista)) return { dividendos: [], eventos: [] };
  const dia = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const corte = new Date(Date.parse(`${hoje}T00:00:00Z`) - 730 * 86400000).toISOString().slice(0, 10);
  const dividendos: { ticker: string; data_com: string; data_pagamento: string | null; tipo: string; valor: number | null }[] = [];
  for (const item of lista) {
    const r = item as { lastDatePrior?: unknown; paymentDate?: unknown; rate?: unknown; label?: unknown } | null;
    const dataCom = dia(r?.lastDatePrior);
    if (!dataCom || dataCom < corte) continue;
    const rotulo = typeof r?.label === "string" ? r.label.toLowerCase() : "";
    const tipo = rotulo.includes("jcp") || rotulo.includes("juros") ? "jcp" : rotulo.includes("rend") ? "rendimento" : "dividendo";
    const valor = typeof r?.rate === "number" && Number.isFinite(r.rate) ? r.rate : null;
    if (dividendos.some(d => d.data_com === dataCom && d.tipo === tipo)) continue;
    dividendos.push({ ticker, data_com: dataCom, data_pagamento: dia(r?.paymentDate), tipo, valor });
  }
  const eventos = dividendos.filter(d => d.data_com >= hoje).map(d => ({
    ticker, tipo: "data_com", data: d.data_com,
    descricao: `Data-com de ${d.tipo === "jcp" ? "JCP" : d.tipo}${d.valor != null ? ` (R$ ${d.valor.toFixed(4).replace(".", ",")} por ação)` : ""} · brapi.dev`,
  }));
  return { dividendos, eventos };
}

export function parseOptions(rows: unknown[], ticker: string, expiry: string, _collectedAt: string) {
  return rows.flatMap((row) => {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !["CALL", "PUT"].includes(row[2]) || typeof row[5] !== "number" || !Number.isFinite(row[5]) || row[5] <= 0) return [];
    const tradeDate = typeof row[11] === "string" ? row[11] : "";
    const date = /^\d{4}-\d{2}-\d{2}$/.test(tradeDate) ? `${tradeDate}T00:00:00-03:00` : tradeDate;
    // Never present retrieval time as the original option quote time.
    if (!date || !Number.isFinite(Date.parse(date))) return [];
    const code = row[0].split("_")[0];
    if (!code || !/^[A-Z0-9]{4}[A-X]\d{1,4}(W\d|E)?$/.test(code) || code.slice(0, 4) !== ticker.slice(0, 4)) return [];
    return [{ ticker: code, ativo: ticker, ativo_base: ticker, tipo: row[2] as string,
      strike: row[5] as number, ultimo: typeof row[8] === "number" ? row[8] : null,
      negocios: typeof row[9] === "number" ? row[9] : null,
      volume: typeof row[10] === "number" ? row[10] : null,
      vencimento: expiry, data_coleta: new Date(date).toISOString(), bid: null, ask: null, iv: null, delta: null }];
  });
}

export function parseProviderChain(payload: unknown, ticker: string, collectedAt: string) {
  const response = payload as { success?: boolean; requests?: { type?: string; error?: unknown; results?: unknown }[] } | null;
  const request = response?.requests?.find(r => r.type === "OptionsChain");
  const chain = request?.results as { underlying_asset?: { t?: string }; columns?: { id?: string }[]; expirations?: { dt?: string; calls?: unknown[]; puts?: unknown[] }[] } | null;
  if (!response?.success || request?.error || chain?.underlying_asset?.t !== ticker || !Array.isArray(chain.columns) || !Array.isArray(chain.expirations)) throw new Error("Grade indisponível ou ativo da fonte não confirmado.");
  const columns = chain.columns.map(c => c.id);
  if (["suffix", "s", "p", "h", "n", "f"].some(id => !columns.includes(id))) throw new Error("Colunas obrigatórias ausentes na grade.");
  const value = (row: unknown[], id: string) => row[columns.indexOf(id)];
  const numeric = (row: unknown[], id: string) => {
    const v = value(row, id);
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  return chain.expirations.flatMap(expiry => {
    if (!expiry.dt || !/^\d{4}-\d{2}-\d{2}$/.test(expiry.dt)) return [];
    const input = [...(expiry.calls ?? []).map(row => ({ row, type: "CALL" })), ...(expiry.puts ?? []).map(row => ({ row, type: "PUT" }))];
    if (input.length < 5) return [];
    const mapped = input.map(({ row, type }) => Array.isArray(row) ? [`${ticker.slice(0, 4)}${value(row, "suffix")}`, "", type, "", "", value(row, "s"), 0, 0, value(row, "p"), value(row, "n"), value(row, "f"), value(row, "h")] : null);
    const parsed = validateOptionGrid(mapped, ticker, expiry.dt, collectedAt);
    const originals = new Map(input.flatMap(({ row }) => Array.isArray(row) ? [[`${ticker.slice(0, 4)}${value(row, "suffix")}`, row] as const] : []));
    return parsed.map(quote => {
      const row = originals.get(quote.ticker) ?? [];
      const iv = numeric(row, "i");
      return { ...quote, bid: numeric(row, "b"), ask: numeric(row, "a"), iv: iv !== null && iv > 0 ? iv : null, delta: numeric(row, "d"), gamma: numeric(row, "g"), theta: numeric(row, "tf"), vega: numeric(row, "v"), fonte: "https://opcoes.net.br/opcoes/bovespa" };
    });
  });
}

// Reject broken/misattributed grids before any shared write or signal calculation.
export function validateOptionGrid(rows: unknown[], ticker: string, expiry: string, collectedAt: string) {
  const parsed = parseOptions(rows, ticker, expiry, collectedAt);
  const structural = rows.filter(row => {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !["CALL", "PUT"].includes(row[2]) || typeof row[5] !== "number" || !Number.isFinite(row[5]) || row[5] <= 0) return false;
    const code = row[0].split("_")[0];
    return !!code && /^[A-Z0-9]{4}[A-X]\d{1,4}(W\d|E)?$/.test(code) && code.slice(0, 4) === ticker.slice(0, 4);
  });
  if (rows.length < 5 || structural.length < rows.length * 0.9) throw new Error("Grade reprovada: poucas linhas válidas, campos alterados ou ativo não confirmado.");
  return [...new Map(parsed.map(row => [row.ticker, row])).values()];
}