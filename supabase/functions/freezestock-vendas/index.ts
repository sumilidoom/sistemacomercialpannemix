// freezestock-vendas — painel "Vendas terceirizadas" do Sistema Comercial.
// SOMENTE LEITURA: lê as vendas das lojas terceirizadas registradas no FreezeStock
// (freezestock_movimentacoes, tipo 'venda') e devolve só números agregados.
// "A receber" = quantidade vendida × preço da tabela do Sankhya da loja (mesma regra do FreezeStock).
import postgres from 'npm:postgres@3.4.5'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false, idle_timeout: 20 })
const DIA = /^\d{4}-\d{2}-\d{2}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function addDias(iso: string, n: number) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
function diasEntre(a: string, b: string) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000) }

// base de vendas de um período, com o preço da tabela Sankhya da loja e a seção do produto
function base(tx: any, ini: string, fim: string, rede: string | null, loja: string | null, secao: string | null, prod: string | null) {
  return tx`
    with lj as (
      select l.id, l.nome, l.cidade, l.codtab_sankhya, l.ativo, r.id rede_id, coalesce(r.nome,'Sem rede') rede
      from freezestock_lojas l left join freezestock_redes r on r.id = l.rede_id
      where (${rede}::uuid is null or l.rede_id = ${rede}::uuid) and (${loja}::uuid is null or l.id = ${loja}::uuid)
    ),
    pr as (
      select distinct on (codtab, codigo) codtab, codigo, preco
      from freezestock_tabela_preco order by codtab, codigo, dtvigor desc nulls last, nutab desc nulls last
    )
    select m.loja_id, lj.nome loja, lj.cidade, lj.rede, lj.rede_id, p.codigo, p.descricao,
           upper(coalesce(nullif(trim(p.unidade_medida),''),'UN')) un,
           coalesce(d.nm_secao,'SEM SEÇÃO') secao, coalesce(d.nm_grupo,'SEM GRUPO') grupo,
           (m.data_hora at time zone 'America/Fortaleza')::date dia,
           m.quantidade q, coalesce(m.valor,0) valor, coalesce(m.quantidade * pr.preco, 0) rec, (pr.preco is not null) tem_preco
    from freezestock_movimentacoes m
    join lj on lj.id = m.loja_id
    join freezestock_produtos p on p.id = m.produto_id
    left join dim_produto d on d.referencia = 'S' || p.codigo
    left join pr on pr.codtab = lj.codtab_sankhya and pr.codigo = p.codigo
    where not m.anulada and m.tipo = 'venda'
      and m.data_hora >= (${ini}::date::timestamp at time zone 'America/Fortaleza')
      and m.data_hora <  ((${fim}::date + 1)::timestamp at time zone 'America/Fortaleza')
      and (${secao}::text is null or coalesce(d.nm_secao,'SEM SEÇÃO') = ${secao}::text)
      and (${prod}::text is null or p.codigo = ${prod}::text)`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  const json = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } })
  try {
    let b: any = {}; try { b = await req.json() } catch (_) {}
    const ini = String(b.ini || ''), fim = String(b.fim || '')
    if (!DIA.test(ini) || !DIA.test(fim) || fim < ini) return json({ ok: false, erro: 'Período inválido' }, 400)
    if (diasEntre(ini, fim) > 400) return json({ ok: false, erro: 'Período máximo: 400 dias' }, 400)
    const rede = UUID.test(String(b.rede || '')) ? String(b.rede) : null
    const loja = UUID.test(String(b.loja || '')) ? String(b.loja) : null
    const secao = b.secao ? String(b.secao).slice(0, 80) : null
    const prod = /^[0-9A-Za-z._-]{1,30}$/.test(String(b.prod || '')) ? String(b.prod) : null
    const n = diasEntre(ini, fim) + 1, aFim = addDias(ini, -1), aIni = addDias(aFim, -(n - 1))

    const out = await sql.begin('read only', async (tx: any) => {
      const [res] = await tx`
        with v as (${base(tx, ini, fim, rede, loja, secao, prod)}),
        a as (${base(tx, aIni, aFim, rede, loja, secao, prod)})
        select json_build_object(
          'tot', (select json_build_object('valor', round(sum(valor),2), 'vol', round(sum(q),3), 'rec', round(sum(rec),2), 'n', count(*),
                   'dias', count(distinct dia), 'lojas', count(distinct loja_id), 'prods', count(distinct codigo),
                   'sem_preco', count(*) filter (where not tem_preco), 'ult', max(dia)) from v),
          'ant', (select json_build_object('valor', round(sum(valor),2), 'vol', round(sum(q),3), 'rec', round(sum(rec),2), 'dias', count(distinct dia), 'lojas', count(distinct loja_id)) from a),
          'serie', (select coalesce(json_agg(x order by x.dia),'[]') from (select dia, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec, count(distinct loja_id) lojas from v group by dia) x),
          'lojas', (select coalesce(json_agg(x order by x.valor desc),'[]') from (
                     select v.loja_id id, v.loja nome, v.rede, v.cidade, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec,
                            count(distinct dia) dias, max(dia) ult, count(distinct codigo) prods,
                            (select round(sum(a.valor),2) from a where a.loja_id = v.loja_id) valor_ant
                     from v group by v.loja_id, v.loja, v.rede, v.cidade) x),
          'produtos', (select coalesce(json_agg(x order by x.valor desc),'[]') from (
                     select v.codigo, v.descricao, v.un, v.secao, v.grupo, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec,
                            count(distinct loja_id) lojas, (select round(sum(a.valor),2) from a where a.codigo = v.codigo) valor_ant
                     from v group by v.codigo, v.descricao, v.un, v.secao, v.grupo) x),
          'redes', (select coalesce(json_agg(x order by x.valor desc),'[]') from (select rede, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec, count(distinct loja_id) lojas from v group by rede) x),
          'secoes', (select coalesce(json_agg(x order by x.valor desc),'[]') from (select secao, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec from v group by secao) x),
          'unidades', (select coalesce(json_agg(x order by x.vol desc),'[]') from (select un, round(sum(q),3) vol from v group by un) x),
          'semana', (select coalesce(json_agg(x order by x.dow),'[]') from (select extract(isodow from dia)::int dow, round(sum(valor),2) valor, count(distinct dia) dias from v group by 1) x)
        ) r`
      const [flt] = await tx`
        select json_build_object(
          'redes', (select coalesce(json_agg(json_build_object('id', id, 'nome', nome) order by nome),'[]') from freezestock_redes),
          'lojas', (select coalesce(json_agg(json_build_object('id', id, 'nome', nome, 'rede', rede_id, 'ativo', ativo) order by nome),'[]') from freezestock_lojas),
          'secoes', (select coalesce(json_agg(distinct coalesce(d.nm_secao,'SEM SEÇÃO')),'[]') from freezestock_produtos p left join dim_produto d on d.referencia = 'S' || p.codigo),
          'ultima_venda', (select max((data_hora at time zone 'America/Fortaleza')::date) from freezestock_movimentacoes where tipo = 'venda' and not anulada)
        ) f`
      return { ...res.r, filtros: flt.f }
    })
    return json({ ok: true, ini, fim, ant_ini: aIni, ant_fim: aFim, ...out })
  } catch (e) {
    return json({ ok: false, erro: String(e).slice(0, 300) }, 500)
  }
})
