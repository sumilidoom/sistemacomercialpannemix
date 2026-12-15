// sankhya-tabelas-preco — tabelas de preço do Sankhya para o Sistema Comercial (somente leitura).
//
//   POST {}               → lista das tabelas (TGFNTA): codtab, nome, ativa, última vigência,
//                           nº de parceiros que usam a tabela. Usada no campo "Tabela de preço" dos contratos.
//   POST { codtab: 123 }  → itens da tabela: preço vigente de cada produto (TGFTAB/TGFEXC, vigência
//                           mais recente até hoje) com a descrição (TGFPRO). Usada no contrato (DOCX)
//                           e para conferir a tabela.
//
// Credenciais do Sankhya nos mesmos secrets das outras funções (SANKHYA_CLIENT_ID, SANKHYA_CLIENT_SECRET,
// SANKHYA_XTOKEN). Respostas em cache por 30 minutos.

const H = Deno.env.get('SANKHYA_HOST') || 'https://api.sankhya.com.br'
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

let tokenCache: { t: number; v: string } | null = null
async function autenticar(): Promise<string> {
  if (tokenCache && Date.now() - tokenCache.t < 4 * 60 * 1000) return tokenCache.v
  const id = Deno.env.get('SANKHYA_CLIENT_ID'), sec = Deno.env.get('SANKHYA_CLIENT_SECRET'), xt = Deno.env.get('SANKHYA_XTOKEN')
  if (!id || !sec || !xt) throw new Error('Faltam secrets do Sankhya.')
  const r = await fetch(`${H}/authenticate`, {
    method: 'POST',
    headers: { 'X-Token': xt, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: id, client_secret: sec, grant_type: 'client_credentials' }).toString(),
  })
  if (!r.ok) throw new Error(`Falha na autenticação Sankhya (${r.status})`)
  const d = await r.json()
  const t = d.access_token || d.bearerToken || d.token
  if (!t) throw new Error('Autenticação Sankhya sem token.')
  tokenCache = { t: Date.now(), v: t }
  return t
}

async function consulta(sql: string): Promise<Record<string, any>[]> {
  const bearer = await autenticar()
  const r = await fetch(`${H}/gateway/v1/mge/service.sbr?serviceName=DbExplorerSP.executeQuery&outputType=json`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ serviceName: 'DbExplorerSP.executeQuery', requestBody: { sql } }),
  })
  if (!r.ok) throw new Error(`Falha na consulta Sankhya (${r.status})`)
  const d = await r.json()
  if (d?.status && String(d.status) !== '1') throw new Error('Sankhya: ' + (d.statusMessage || 'erro'))
  const meta: string[] = d?.responseBody?.fieldsMetadata?.map((f: any) => f.name) || []
  return (d?.responseBody?.rows || []).map((row: any[]) => Object.fromEntries(meta.map((n, i) => [n, row[i]])))
}

// "ddMMyyyy HH:mm:ss" ou "dd/MM/yyyy" → "yyyy-MM-dd"
const dataSankhya = (v: unknown) => {
  const m = String(v ?? '').match(/^(\d{2})\/?(\d{2})\/?(\d{4})/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

const cache = new Map<string, { t: number; v: unknown }>()
async function emCache(chave: string, f: () => Promise<unknown>) {
  const c = cache.get(chave)
  if (c && Date.now() - c.t < 30 * 60 * 1000) return c.v
  const v = await f()
  cache.set(chave, { t: Date.now(), v })
  return v
}

async function listarTabelas() {
  const sqlBase = (comAtivo: boolean) => `SELECT N.CODTAB, N.NOMETAB${comAtivo ? ', N.ATIVO' : ''},
      (SELECT MAX(T.DTVIGOR) FROM TGFTAB T WHERE T.CODTAB = N.CODTAB AND T.DTVIGOR <= SYSDATE) ULTVIG,
      (SELECT COUNT(*) FROM TGFPAR P WHERE P.CODTAB = N.CODTAB AND P.ATIVO = 'S') PARCEIROS
    FROM TGFNTA N WHERE N.CODTAB > 0 ORDER BY N.NOMETAB`
  let linhas: Record<string, any>[]
  try { linhas = await consulta(sqlBase(true)) } catch { linhas = await consulta(sqlBase(false)) }
  return linhas
    .map((r) => ({
      codtab: Number(r.CODTAB),
      nome: String(r.NOMETAB || '').trim() || `Tabela ${r.CODTAB}`,
      ativa: r.ATIVO == null ? true : String(r.ATIVO).toUpperCase() !== 'N',
      ultima_vigencia: dataSankhya(r.ULTVIG),
      parceiros: Number(r.PARCEIROS) || 0,
    }))
    // tabelas sem nenhuma vigência não têm preço: ficam de fora
    .filter((t) => Number.isInteger(t.codtab) && t.ultima_vigencia)
}

async function itensTabela(codtab: number) {
  const linhas = await consulta(`SELECT CODPROD, DESCRPROD, VLRVENDA, DTVIGOR FROM (
      SELECT E.CODPROD, P.DESCRPROD, E.VLRVENDA, T.DTVIGOR,
             ROW_NUMBER() OVER (PARTITION BY E.CODPROD ORDER BY T.DTVIGOR DESC, T.NUTAB DESC) RN
        FROM TGFTAB T JOIN TGFEXC E ON E.NUTAB = T.NUTAB LEFT JOIN TGFPRO P ON P.CODPROD = E.CODPROD
       WHERE T.CODTAB = ${codtab} AND T.DTVIGOR <= SYSDATE AND NVL(E.VLRVENDA, 0) > 0
    ) WHERE RN = 1 ORDER BY DESCRPROD`)
  return linhas.map((r) => ({
    codigo: String(r.CODPROD).trim(),
    nome: String(r.DESCRPROD || '').trim(),
    preco: Number(r.VLRVENDA),
    vigencia: dataSankhya(r.DTVIGOR),
  }))
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ ok: false, erro: 'Use POST.' }, 405)
  let corpo: any = {}
  try { corpo = JSON.parse((await req.text()) || '{}') } catch { /* corpo vazio */ }
  try {
    if (corpo.codtab != null) {
      const codtab = Number(corpo.codtab)
      if (!Number.isInteger(codtab) || codtab <= 0) return json({ ok: false, erro: 'codtab inválido.' }, 400)
      const itens = await emCache('itens:' + codtab, () => itensTabela(codtab))
      return json({ ok: true, codtab, itens })
    }
    const tabelas = await emCache('lista', listarTabelas)
    return json({ ok: true, tabelas })
  } catch (e) {
    return json({ ok: false, erro: (e as Error).message }, 502)
  }
})
