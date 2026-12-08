import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { exigirAdmin } from "./admin";
import { liquidarVencidos } from "./settlement";
import { apagarSinaisInvalidos } from "./signal-maintenance";
import { alinharCotacoes } from "./alinhamento";
import { parseProviderChain, parseOptionTickers, parseYahooNews, parseGoogleNewsRss, parseBrapiDividendos, rankLiquidTargets } from "./market-data";
import { providerBlocked, retryAfterSeconds, readSchedule, canRecalculateSignals } from "./collection-policy";
import { analisarTecnica, candlesDe } from "./tecnica";
import { hvMetricas } from "./hv";
import { gerarSinais, calcularAlertas, ivMetricas, ivRankSerie, selecionarIvRank, num, PARAMS_PADRAO, ESTRATEGIAS, type Ctx, type LinhaGrade, type Params, type EstrategiaKey } from "./signal-engine";

const DEFASAGEM_DIAS = 4;

const CDI_REFERENCIA = 0.15; // usada quando o Banco Central está indisponível

async function obterCdi(): Promise<{ cdi: number; estimado: boolean }> {
  const manual = Number(process.env["CDI_ANUAL"]);
  if (Number.isFinite(manual) && manual > 0) return { cdi: manual > 1 ? manual / 100 : manual, estimado: false };
  try {
    const response = await fetch("https://api.bcb.gov.br/dados/serie/bcdata.sgs.4389/dados/ultimos/1?formato=json", { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rows = JSON.parse(await response.text()) as { valor: string }[];
    const last = Array.isArray(rows) ? rows[rows.length - 1] : undefined;
    const v = Number(last?.valor?.replace(",", "."));
    if (!Number.isFinite(v) || v <= 0) throw new Error("valor ausente");
    return { cdi: v / 100, estimado: false };
  } catch {
    return { cdi: CDI_REFERENCIA, estimado: true };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rodarMotor(db: any, userDb: any, ticker: string) {
  const hojeStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const hoje = new Date(`${hojeStr}T00:00:00Z`);
  const desde = new Date(hoje.getTime() - DEFASAGEM_DIAS * 86400000).toISOString();
  const [ativo, grade, par, fund, divs, evs, news, hist, cdi] = await Promise.all([
    db.from("ativos").select("preco,historico_precos,iv_rank_1y,iv_percentil_1y,iv_atualizado_em").eq("ticker", ticker).maybeSingle(),
    db.from("opcoes_grade").select("ticker,tipo,strike,vencimento,bid,ask,ultimo,negocios,iv,delta,data_coleta").eq("ativo_base", ticker).gte("data_coleta", desde).order("data_coleta", { ascending: false }).limit(5000),
    userDb.from("parametros").select("*").order("updated_at", { ascending: false }).limit(1),
    db.from("fundamentos").select("dy,valuation_score").eq("ticker", ticker).order("data", { ascending: false }).limit(1),
    db.from("dividendos").select("data_com").eq("ticker", ticker).gte("data_com", hojeStr),
    db.from("eventos").select("data,tipo").eq("ticker", ticker).gte("data", hojeStr),
    db.from("noticias").select("sentimento").eq("ticker", ticker).gte("publicado_em", new Date(hoje.getTime() - 7 * 86400000).toISOString()),
    db.from("opcoes_grade").select("data_coleta,iv,delta").eq("ativo_base", ticker).gte("data_coleta", new Date(hoje.getTime() - 365 * 86400000).toISOString()).not("iv", "is", null).not("delta", "is", null).limit(20000),
    obterCdi(),
  ]);
  for (const r of [ativo, grade, fund, divs, evs, news, hist]) if (r.error) throw new Error(r.error.message);
  // Datas alinhadas: só entram opções negociadas no mesmo pregão (o mais recente), precificadas com o fechamento do ativo daquele pregão.
  const alinh = alinharCotacoes((grade.data ?? []) as LinhaGrade[], ativo.data?.historico_precos, num(ativo.data?.preco), hojeStr);
  if (!alinh.linhas.length) throw new Error(alinh.avisos[0] ?? `sem grade de opções negociada nos últimos ${DEFASAGEM_DIAS} dias`);
  if (!alinh.spot) throw new Error(alinh.avisos[0] ?? "sem preço do ativo");
  const S0 = alinh.spot;
  const hojeRef = new Date(`${alinh.dataRef}T00:00:00Z`);
  const params: Params = { ...PARAMS_PADRAO };
  const p0 = par.data?.[0];
  if (p0) {
    if (p0.capital != null) params.capital = Number(p0.capital);
    params.risco_max_pct = Number(p0.risco_max_pct ?? params.risco_max_pct);
    params.liquidez_min_negocios = Number(p0.liquidez_min_negocios ?? params.liquidez_min_negocios);
    params.spread_max_pct = Number(p0.spread_max_pct ?? params.spread_max_pct);
    params.prob_lucro_min = Number(p0.prob_lucro_min ?? params.prob_lucro_min);
    if (Array.isArray(p0.estrategias_ativas)) params.estrategias_ativas = (p0.estrategias_ativas as string[]).filter((k): k is EstrategiaKey => k in ESTRATEGIAS);
  }
  const dy = num(fund.data?.[0]?.dy);
  const sents = ((news.data ?? []) as { sentimento: unknown }[]).map(n => num(n.sentimento)).filter((x): x is number => x !== null);
  // Leitura técnica e volatilidade (método): IV das opções (60+ pregões) > HV do ativo (estimativa).
  const candles = candlesDe(ativo.data?.historico_precos);
  const tecnica = analisarTecnica(candles);
  const ivReal = ivMetricas(hist.data ?? []);
  const hv = hvMetricas(candles);
  const iv = selecionarIvRank(ativo.data, ivReal?.rank ?? null);
  let ivr: number | null = null, ivp: number | null = null, ivFonte: "oplab" | "iv" | "hv" | null = null;
  if (iv.fonte === "oplab") { ivr = iv.rank; ivp = num(ativo.data?.iv_percentil_1y); ivFonte = "oplab"; }
  else if (ivReal) { ivr = ivReal.rank; ivp = ivReal.percentil; ivFonte = "iv"; }
  else if (hv) { ivr = hv.rank; ivp = hv.percentil; ivFonte = "hv"; }
  const ctx: Ctx = {
    q: dy === null ? 0 : dy > 1 ? dy / 100 : dy,
    valuation_score: num(fund.data?.[0]?.valuation_score),
    sentimento: sents.length ? sents.reduce((a, b) => a + b, 0) / sents.length : null,
    datas_com: ((divs.data ?? []) as { data_com: string }[]).map(d => new Date(`${d.data_com}T00:00:00Z`)),
    datas_balanco: ((evs.data ?? []) as { data: string; tipo: string }[]).filter(e => ["balanco", "resultados"].includes(e.tipo)).map(e => new Date(`${e.data}T00:00:00Z`)),
    ivr, ivp, ivFonte, tecnica,
  };
  const r = Math.log(1 + cdi.cdi);
  const sinais = await gerarSinais(ticker, S0, alinh.linhas, ctx, params, hojeRef, r);
  const [, mesRef, diaRef] = alinh.dataRef.split("-");
  for (const sinal of sinais) {
    sinal.motivos.push(`Cotações do pregão de ${diaRef}/${mesRef}, com o fechamento do ativo no mesmo dia`);
    if (alinh.pregoesDefasagem > 1) sinal.riscos.push("cotacao_defasada");
  }
  if (ivFonte === "oplab") for (const sinal of sinais) sinal.motivos.push("IV Rank de um ano fornecido pela OpLab");

  const agora = new Date().toISOString();
  const ex = await db.from("sinais").select("id,chave,score,ticker,estrategia").eq("status", "ativo").eq("ticker", ticker).gte("vencimento", hojeStr);
  if (ex.error) throw new Error(ex.error.message);
  const existentes = new Map<string, { id: number; score: number | null; ticker: string; estrategia: string }>((ex.data ?? []).map((e: { chave: string; id: number; score: number | null; ticker: string; estrategia: string }) => [e.chave, e]));
  const novos = new Map(sinais.map(s => [s.chave, s]));
  const { alertas, remover } = calcularAlertas(existentes, novos);
  const ids = new Map<string, number>([...existentes].map(([k, e]) => [k, e.id]));
  if (sinais.length) {
    const rows = sinais.map(s => ({ chave: s.chave, ticker: s.ticker, estrategia: s.estrategia, vencimento: s.vencimento, pernas: s.pernas, dias_vencimento: s.dias_vencimento, preco_ativo: s.preco_ativo, credito_debito: s.credito_debito, lucro_max: s.lucro_max, perda_max: s.perda_max, breakevens: s.breakevens, prob_lucro: s.prob_lucro, valor_esperado: s.valor_esperado, retorno_sobre_risco: s.retorno_sobre_risco, iv_rank: s.iv_rank, score: s.score, fatores: s.fatores, gregas: s.gregas, curva_payoff: s.curva_payoff, motivos: s.motivos, riscos: s.riscos, plano: s.plano ?? null, status: "ativo", atualizado_em: agora }));
    const up = await db.from("sinais").upsert(rows, { onConflict: "chave" }).select("id,chave");
    if (up.error) throw new Error(up.error.message);
    for (const row of up.data ?? []) ids.set(row.chave, row.id);
    const h = await db.from("sinais_historico").insert(sinais.filter(s => ids.has(s.chave)).map(s => ({ sinal_id: ids.get(s.chave), score: s.score, prob_lucro: s.prob_lucro, preco_ativo: s.preco_ativo })));
    if (h.error) throw new Error(h.error.message);
  }
  const removidos = await apagarSinaisInvalidos(db, remover);
  const feitos = await db.from("alertas").select("sinal_id,tipo").gte("criado_em", `${hojeStr}T00:00:00`);
  const ja = new Set(((feitos.data ?? []) as { sinal_id: number; tipo: string }[]).map(a => `${a.sinal_id}:${a.tipo}`));
  const novosAlertas = alertas.filter(a => ids.has(a.chave) && !ja.has(`${ids.get(a.chave)}:${a.tipo}`)).map(a => ({ sinal_id: ids.get(a.chave), tipo: a.tipo, mensagem: a.mensagem }));
  if (novosAlertas.length) {
    const a = await db.from("alertas").insert(novosAlertas);
    if (a.error) throw new Error(a.error.message);
  }
  return { sinais: sinais.length, removidos, alertas: novosAlertas.length, cdi: cdi.cdi, cdiEstimado: cdi.estimado, semBidAsk: sinais.some(s => s.riscos.includes("preco_sem_bid_ask")), ivFonte: ivFonte ?? iv.fonte };
}

async function optionCatalog() {
  const response = await fetch("https://opcoes.net.br/sitemaps/acoes-com-opcoes.xml", { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Lista de ativos: HTTP ${response.status}`);
  const tickers = parseOptionTickers(await response.text());
  if (!tickers.length) throw new Error("A fonte não retornou a lista de ativos com opções.");
  return tickers;
}

export const collectionTargets = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await exigirAdmin(context.supabase);
    // Authenticate before consulting the server-owned catalog or writing shared rows.
    const tickers = await optionCatalog();
    const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
    const { error } = await db.from("ativos").upsert(tickers.map(ticker => ({ ticker })), { onConflict: "ticker", ignoreDuplicates: true });
    if (error) throw new Error("Não foi possível registrar a lista de ativos.");
    const readable = await context.supabase.from("ativos").select("ticker").in("ticker", tickers);
    if (readable.error) throw new Error("Não foi possível consultar os ativos para coleta.");
    return (readable.data ?? []).map(row => row.ticker).sort();
  });

export const liquidCollectionTargets = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await exigirAdmin(context.supabase);
    const tickers = await optionCatalog();
    const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
    const registered = await db.from("ativos").upsert(tickers.map(ticker => ({ ticker })), { onConflict: "ticker", ignoreDuplicates: true });
    if (registered.error) throw new Error("Não foi possível registrar os ativos do ranking.");
    const readable = await context.supabase.from("ativos").select("ticker").in("ticker", tickers);
    if (readable.error) throw new Error("Não foi possível consultar os ativos disponíveis.");
    const stocks: unknown[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await fetch(`https://brapi.dev/api/quote/list?sortBy=volume&sortOrder=desc&limit=1000&page=${page}`, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error("Ranking de liquidez indisponível; nenhuma coleta iniciada.");
      const payload = await response.json() as { stocks?: unknown[]; hasNextPage?: boolean };
      if (!Array.isArray(payload.stocks)) throw new Error("Ranking não disponibilizado pela fonte.");
      stocks.push(...payload.stocks);
      if (!payload.hasNextPage) return { tickers: rankLiquidTargets({ stocks }, (readable.data ?? []).map(row => row.ticker)), source: "brapi.dev", metric: "Volume financeiro estimado: fechamento × quantidade negociada, último pregão disponível" };
    }
    throw new Error("Cobertura incompleta do ranking; nenhuma coleta iniciada.");
  });

export const collectMarket = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ ticker: z.string().regex(/^[A-Z]{4}\d{1,2}$/), optionsOnly: z.boolean().optional() }).parse(input))
  .handler(async ({ data, context }) => {
    await exigirAdmin(context.supabase);
    // Only collect registered, user-readable assets; no arbitrary URLs or submitted market values.
    const [asset, signal] = await Promise.all([
      context.supabase.from("ativos").select("ticker").eq("ticker", data.ticker).limit(1),
      context.supabase.from("sinais").select("ticker").eq("ticker", data.ticker).eq("status", "ativo").limit(1),
    ]);
    if (asset.error || signal.error || (!asset.data?.length && !signal.data?.length)) throw new Error("Ativo não disponível para coleta.");
    const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
    const ticker = data.ticker;
    const warnings: string[] = [];
    let historyCount = 0;
    let optionsCount = 0;
    let newsCount = 0;
    let eventsCount = 0;
    const now = new Date().toISOString();
    const reservation = await db.rpc("claim_options_collection", { p_ticker: ticker });
    if (reservation.error) throw new Error("Não foi possível reservar a coleta. Nenhuma consulta foi enviada à fonte.");
    const schedule = readSchedule(reservation.data);
    if (schedule.kind !== "ready") return { ticker, signalsCount: 0, historyCount, optionsCount, newsCount, eventsCount, warnings: [], notes: "", schedule, retry: false, circuit: schedule.circuit ?? false, nextAt: schedule.until };
    const token = schedule.token;
    if (!token) throw new Error("Reserva da coleta indisponível.");
    let blocked = false;
    let retrySeconds = 0;
    let outcome = "error";
    let validatedQuotes = 0;
    const optionsJson = async (url: string) => {
      const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json", "Referer": "https://opcoes.net.br/opcoes/bovespa" }, signal: AbortSignal.timeout(20000) });
      const text = await response.text();
      if (providerBlocked(response.status, text)) {
        blocked = true;
        retrySeconds = retryAfterSeconds(response.headers.get("Retry-After"));
        throw new Error("A fonte limitou as consultas; novas tentativas respeitarão a pausa indicada.");
      }
      if (!response.ok) throw new Error(`Fonte retornou HTTP ${response.status}`);
      return JSON.parse(text);
    };
    const json = async (url: string) => {
      const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`Fonte retornou HTTP ${response.status}`);
      return response.json();
    };
    try { if (!data.optionsOnly) {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}.SA?range=1y&interval=1d`;
      const payload = await json(url);
      const result = payload.chart?.result?.[0];
      const quotes = result?.indicators?.quote?.[0];
      if (!result || !quotes || !Number.isFinite(result.meta?.regularMarketPrice) || !Number.isFinite(result.meta?.regularMarketTime)) throw new Error("Cotação ausente na fonte");
      const history = (result.timestamp ?? []).flatMap((timestamp: number, i: number) => Number.isFinite(quotes.close?.[i]) ? [{ momento: new Date(timestamp * 1000).toISOString(), abertura: quotes.open?.[i] ?? null, maxima: quotes.high?.[i] ?? null, minima: quotes.low?.[i] ?? null, fechamento: quotes.close[i], volume: quotes.volume?.[i] ?? null }] : []);
      const { error } = await db.from("ativos").upsert({ ticker, nome: result.meta.longName ?? result.meta.shortName ?? ticker, preco: result.meta.regularMarketPrice, atualizado_em: new Date(result.meta.regularMarketTime * 1000).toISOString(), historico_precos: history, fonte_preco: url }, { onConflict: "ticker" });
      if (error) throw error;
      historyCount = history.length;
    }
    } catch (error) { warnings.push(`Cotações: ${error instanceof Error ? error.message : "falha na coleta"}`); }
    try {
      const query = new URLSearchParams({ r0t: "LastQuotesInfo", r1t: "OptionsChain", "r1p.underlying_asset_id": ticker, "r1p.skip": "0", "r1p.load": "8", "r1p.columns_info": "true", "r1p.underlying_quotes": "true" });
      const payload = await optionsJson(`https://opcoes.net.br/api/v1?${query}`);
      const allRows = parseProviderChain(payload, ticker, now);
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      const selected = [...new Set(allRows.map(row => row.vencimento))].filter(date => {
        const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000;
        return days >= 15 && days <= 60;
      }).sort().slice(0, 3);
      for (const expiry of selected) {
        const rows = allRows.filter(row => row.vencimento === expiry);
        validatedQuotes += rows.length;
        // Uma cotação por opção por dia (índice único ticker+data_coleta): repetir a coleta atualiza em vez de duplicar.
        const unicas = [...new Map(rows.map(row => [`${row.ticker}:${row.data_coleta.slice(0, 10)}`, row])).values()];
        const { data: existing, error: readError } = await db.from("opcoes_grade").select("ticker,data_coleta").eq("ativo_base", ticker).eq("vencimento", expiry);
        if (readError) throw readError;
        const known = new Set((existing ?? []).map(r => `${r.ticker}:${r.data_coleta.slice(0, 10)}`));
        for (let i = 0; i < unicas.length; i += 500) {
          const lote = unicas.slice(i, i + 500);
          const { error } = await db.from("opcoes_grade").upsert(lote, { onConflict: "ticker,data_coleta" });
          if (error) throw error;
          optionsCount += lote.filter(r => !known.has(`${r.ticker}:${r.data_coleta.slice(0, 10)}`)).length;
        }
      }
      if (!selected.length) warnings.push("Opções: sem vencimentos retornados pela fonte.");
      if (allRows.some(row => row.bid === null || row.ask === null)) warnings.push("Ofertas: bid/ask não disponibilizados no acesso público de fechamento do Opções.net; gregas disponíveis são salvas, preços do motor sem ofertas continuam estimados.");
      if (validatedQuotes) { outcome = "success"; blocked = false; }
      else warnings.push("Opções: a grade não contém cotações com data de negócio confirmada; dados e sinais existentes preservados.");
    } catch (error) { warnings.push(`Opções: ${error instanceof Error ? error.message : "falha na coleta"}`); }
    const finished = await db.rpc("finish_options_collection", { p_ticker: ticker, p_token: token, p_outcome: blocked ? "blocked" : outcome, p_retry_seconds: retrySeconds });
    if (finished.error) throw new Error("Não foi possível registrar a pausa da coleta; aguarde cinco minutos antes de tentar novamente.");
    const finishData = finished.data as { until?: string; retry?: boolean; circuit?: boolean } | null;
    try { if (!data.optionsOnly) {
      // Google Notícias (RSS, sem login) como fonte principal; o Yahoo só entra se o RSS vier vazio.
      let rows: ReturnType<typeof parseGoogleNewsRss> = [];
      try {
        const rss = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(`${ticker} when:14d`)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
        if (!rss.ok) throw new Error(`HTTP ${rss.status}`);
        rows = parseGoogleNewsRss(await rss.text(), ticker);
      } catch (error) { warnings.push(`Notícias Google: ${error instanceof Error ? error.message : "falha na coleta"}`); }
      if (!rows.length) {
        try { rows = parseYahooNews(await json(`https://query1.finance.yahoo.com/v1/finance/search?q=${ticker}.SA&newsCount=20&quotesCount=0`), ticker); }
        catch (error) { warnings.push(`Notícias Yahoo: ${error instanceof Error ? error.message : "falha na coleta"}`); }
      }
      const existing = await db.from("noticias").select("url").eq("ticker", ticker);
      if (existing.error) throw existing.error;
      const urls = new Set(existing.data.map(row => row.url));
      const fresh = rows.filter(row => { if (urls.has(row.url)) return false; urls.add(row.url); return true; });
      if (fresh.length) { const saved = await db.from("noticias").insert(fresh); if (saved.error) throw saved.error; }
      newsCount = fresh.length;
      if (!rows.length) warnings.push("Notícias: nenhuma fonte retornou notícias para este ticker nos últimos 14 dias.");
    }
    } catch (error) { warnings.push(`Notícias: ${error instanceof Error ? error.message : "falha na coleta"}`); }
    try { if (!data.optionsOnly) {
      // Proventos e data-com pela brapi.dev (BRAPI_TOKEN opcional; sem ele, só alguns tickers respondem).
      const brapiToken = process.env["BRAPI_TOKEN"];
      const hojeBr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      const payload = await json(`https://brapi.dev/api/quote/${ticker}?dividends=true${brapiToken ? `&token=${encodeURIComponent(brapiToken)}` : ""}`);
      const { dividendos, eventos } = parseBrapiDividendos(payload, ticker, hojeBr);
      if (dividendos.length) { const saved = await db.from("dividendos").upsert(dividendos, { onConflict: "ticker,data_com,tipo" }); if (saved.error) throw saved.error; }
      const existing = await db.from("eventos").select("data,tipo").eq("ticker", ticker);
      if (existing.error) throw existing.error;
      const keys = new Set(existing.data.map(row => `${row.data}:${row.tipo}`));
      const fresh = eventos.filter(row => { const key = `${row.data}:${row.tipo}`; if (keys.has(key)) return false; keys.add(key); return true; });
      if (fresh.length) { const saved = await db.from("eventos").insert(fresh); if (saved.error) throw saved.error; }
      eventsCount = fresh.length;
      if (!dividendos.length) warnings.push("Eventos: a brapi.dev não retornou proventos para este ticker (alguns tickers exigem BRAPI_TOKEN). Datas de balanço não são coletadas por fonte pública.");
    }
    } catch (error) { warnings.push(`Eventos (proventos): ${error instanceof Error ? error.message : "falha na coleta"}`); }
    let signalsCount = 0;
    let motorNota = "";
    let liquidadosNota = "";
    let carteiraNota = "";
    const coletaValidada = canRecalculateSignals(blocked, outcome);
    try {
      const l = await liquidarVencidos(db, { ticker });
      if (l.liquidados) liquidadosNota = `${l.liquidados} sinal(is) vencido(s) liquidado(s) com o fechamento do vencimento. `;
      if (l.pendentes) warnings.push(`${l.pendentes} sinal(is) vencido(s) aguardando o preço de fechamento do vencimento`);
    } catch (error) { warnings.push(`Liquidação de vencimentos: ${error instanceof Error ? error.message : "falha"}`); }
    try { if (coletaValidada) {
      const m = await rodarMotor(db, context.supabase, ticker);
      signalsCount = m.sinais;
      motorNota = `Motor de sinais: ${m.sinais} sinais ativos, ${m.removidos} removidos por perda de validade, ${m.alertas} alertas (CDI ${(m.cdi * 100).toFixed(2)}%${m.cdiEstimado ? " estimado — Banco Central indisponível" : ""}); IV Rank: ${m.ivFonte === "oplab" ? "OpLab, um ano" : "histórico disponível"}${m.semBidAsk ? "; preços sem bid/ask usam último negócio com margem de 5%" : ""}.`;
    } else {
      motorNota = "Motor preservado: sinais existentes não foram recalculados ou removidos sem uma grade validada nesta coleta.";
    }
    } catch (error) { warnings.push(`Motor de sinais: ${error instanceof Error ? error.message : "falha no cálculo"}`); }
    if (coletaValidada) try {
      const { atualizarCarteira } = await import("./carteira.server");
      const c = await atualizarCarteira(db, ticker);
      carteiraNota = ` Carteira: ${c.atualizadas} operação(ões) atualizada(s)${c.parciais ? `, ${c.parciais} com cotação incompleta preservada` : ""}.`;
    } catch (error) { warnings.push(`Carteira: ${error instanceof Error ? error.message : "falha na atualização"}`); }
    const notes = `${liquidadosNota}${motorNota}${carteiraNota} Yahoo Finance: ${historyCount} pregões (até 1 ano); ${newsCount} notícias e ${eventsCount} eventos novos; opcoes.net.br: ${optionsCount} cotações salvas, até 3 vencimentos. ${warnings.join("; ")}`;
    const { error } = await db.from("scraper_status").insert({ ativo: ticker, executado_em: now, linhas: historyCount + optionsCount + newsCount + eventsCount, status: warnings.length ? "AVISO" : "OK", notas: notes });
    if (error) throw new Error("Não foi possível registrar o resultado da coleta.");
    return { ticker, signalsCount, historyCount, optionsCount, newsCount, eventsCount, warnings, notes, schedule, retry: finishData?.retry ?? false, circuit: finishData?.circuit ?? false, nextAt: finishData?.until };
  });