// paulinha-chat — ponte segura entre a Paulinha (assistente do Sistema Comercial) e a API do Claude.
//
// O navegador nunca vê a chave da API: ela vem do secret ANTHROPIC_API_KEY ou, se ele não existir,
// da tabela voz_config (chave 'anthropic_api_key' — a mesma do Nito, também usada por
// nutri-ler-rotulo e cmd-ut-ler-recibo).
//
// O laço de ferramentas continua no navegador: as ferramentas da Paulinha leem os dados que o
// sistema já carregou (vendas, tarefas, contratos...). Esta função faz UMA chamada ao Claude por
// requisição e devolve a resposta inteira (content, stop_reason, usage) para o navegador decidir
// se executa ferramentas e chama de novo.
//
// Opcionais (secrets): PAULINHA_MODELO (padrão claude-opus-5-5), PAULINHA_EFFORT (padrão low),
//                      PAULINHA_LIMITE_DIA (padrão 600 chamadas por dia).

import Anthropic from 'npm:@anthropic-ai/sdk'
import { createClient } from 'jsr:@supabase/supabase-js@2'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const MODELO = Deno.env.get('PAULINHA_MODELO') || 'claude-opus-5-5'
const EFFORT = Deno.env.get('PAULINHA_EFFORT') || 'low'
const LIMITE_DIA = Number(Deno.env.get('PAULINHA_LIMITE_DIA') || 600)
const MAX_CORPO = 400_000 // bytes aceitos por requisição
const MAX_MENSAGENS = 60
const MAX_FERRAMENTAS = 30

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

// ── chave da API (secret primeiro; senão voz_config, com cache de 10 min) ──
let chaveCache: { t: number; v: string } | null = null
async function chaveClaude(): Promise<string> {
  const env = Deno.env.get('ANTHROPIC_API_KEY')
  if (env) return env
  if (chaveCache && Date.now() - chaveCache.t < 10 * 60 * 1000) return chaveCache.v
  const { data } = await db.from('voz_config').select('valor').eq('chave', 'anthropic_api_key').maybeSingle()
  const v = String(data?.valor || '').trim()
  if (!v) throw new Error('Chave da API do Claude não configurada (secret ANTHROPIC_API_KEY ou voz_config.anthropic_api_key).')
  chaveCache = { t: Date.now(), v }
  return v
}

// ── limite diário de chamadas (proteção de custo) ──
async function contarUso() {
  const dia = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10) // dia em Fortaleza (UTC-3)
  const { data } = await db.from('pannemix_data').select('value').eq('sheet', 'paulinha_uso').eq('key', dia).maybeSingle()
  const n = data ? Number(JSON.parse(data.value).n || 0) : 0
  if (n >= LIMITE_DIA) throw new Error(`Limite de ${LIMITE_DIA} perguntas por dia atingido.`)
  await db.from('pannemix_data').upsert(
    { sheet: 'paulinha_uso', key: dia, value: JSON.stringify({ n: n + 1 }), updated_at: new Date().toISOString() },
    { onConflict: 'sheet,key' },
  )
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ ok: false, error: 'Use POST.' }, 405)

  const bruto = await req.text()
  if (bruto.length > MAX_CORPO) return json({ ok: false, error: 'Conversa grande demais.' }, 413)
  let corpo: any
  try { corpo = JSON.parse(bruto) } catch { return json({ ok: false, error: 'Corpo inválido.' }, 400) }

  const system = typeof corpo.system === 'string' ? corpo.system.slice(0, 20_000) : ''
  const messages = Array.isArray(corpo.messages) ? corpo.messages : null
  if (!messages || !messages.length || messages.length > MAX_MENSAGENS || messages[0]?.role !== 'user') {
    return json({ ok: false, error: 'Mensagens inválidas.' }, 400)
  }
  const tools = Array.isArray(corpo.tools) ? corpo.tools.slice(0, MAX_FERRAMENTAS) : []

  try { await contarUso() } catch (e) { return json({ ok: false, error: (e as Error).message }, 429) }

  let client: Anthropic
  try { client = new Anthropic({ apiKey: await chaveClaude() }) } catch (e) {
    return json({ ok: false, error: (e as Error).message }, 500)
  }

  try {
    // Recusa de segurança: o servidor da Anthropic repete a mesma pergunta num modelo de reserva
    // (fallbacks "default"); se a corrente inteira recusar, stop_reason volta como "refusal".
    const params: Record<string, unknown> = {
      model: MODELO,
      max_tokens: 16000,
      system,
      messages,
      output_config: { effort: EFFORT },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    }
    if (tools.length) params.tools = tools
    const resp = await client.beta.messages.create(params as any)
    return json({
      ok: true,
      content: resp.content,
      stop_reason: resp.stop_reason,
      stop_details: (resp as any).stop_details ?? null,
      usage: resp.usage,
      model: resp.model,
    })
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json({ ok: false, error: 'Muitas perguntas ao mesmo tempo. Tente de novo em instantes.' }, 429)
    if (e instanceof Anthropic.AuthenticationError) return json({ ok: false, error: 'A chave da API do Claude foi recusada. Confira a chave guardada no Supabase.' }, 502)
    if (e instanceof Anthropic.PermissionDeniedError) return json({ ok: false, error: 'A chave da API do Claude não tem permissão para este modelo.' }, 502)
    if (e instanceof Anthropic.BadRequestError) return json({ ok: false, error: 'O Claude recusou a requisição: ' + e.message }, 400)
    if (e instanceof Anthropic.APIError) return json({ ok: false, error: `Claude respondeu ${e.status}: ${e.message}` }, 502)
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500)
  }
})
