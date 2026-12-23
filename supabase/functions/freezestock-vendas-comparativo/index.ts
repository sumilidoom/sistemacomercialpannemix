// freezestock-vendas-comparativo — "Vendas terceirizadas" do Sistema Comercial, com comparação entre períodos.
// SOMENTE LEITURA: lê as vendas das lojas terceirizadas do FreezeStock (freezestock_movimentacoes, tipo 'venda',
// mais o histórico de freezestock_vendas_historico) e devolve só números agregados.
// "A receber" = quantidade vendida × preço da tabela do Sankhya da loja (mesma regra do FreezeStock).
//
// Comparação justa: cada dia do período é casado com o dia de referência, loja por loja. O par só entra
// se a loja mandou venda nos DOIS dias e nenhum dos dois está fora do padrão (arquivo com vários dias somados
// ou dia praticamente sem venda). Assim loja que começou depois, ou que ainda não mandou arquivo, não distorce.
//   valor = tudo que foi lançado no período · comp = só os dias com par · ant = os dias de referência do par
import postgres from 'npm:postgres@3.4.5'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false, idle_timeout: 20 })
const DIA = /^\d{4}-\d{2}-\d{2}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MODOS = ['mes', 'sem4', 'media', 'ano', 'ant']

function addDias(iso: string, n: number) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
function diasEntre(a: string, b: string) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000) }
// mesmo dia, n meses antes; null quando o dia não existe naquele mês (ex.: 31 de novembro)
function menosMeses(iso: string, n: number) {
  const [y, m, d] = iso.split('-').map(Number), t = y * 12 + (m - 1) - n, ay = Math.floor(t / 12), am = t % 12
  if (d > new Date(Date.UTC(ay, am + 1, 0)).getUTCDate()) return null
  return `${ay}-${String(am + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
function pares(ini: string, fim: string, modo: string) {
  const n = diasEntre(ini, fim) + 1, d: string[] = [], r: string[] = []
  for (let i = 0; i < n; i++) {
    const dia = addDias(ini, i)
    const refs = modo === 'mes' ? [menosMeses(dia, 1)] : modo === 'media' ? [1, 2, 3].map((k) => menosMeses(dia, k))
      : modo === 'ano' ? [menosMeses(dia, 12)] : modo === 'sem4' ? [addDias(dia, -28)] : [addDias(dia, -n)]
    for (const x of refs) if (x && x < ini) { d.push(dia); r.push(x) }
  }
  return { d, r }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  const json = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } })
  try {
    let b: any = {}; try { b = await req.json() } catch (_) {}
    const ini = String(b.ini || ''), fim = String(b.fim || '')
    if (!DIA.test(ini) || !DIA.test(fim) || isNaN(Date.parse(ini)) || isNaN(Date.parse(fim)) || fim < ini) return json({ ok: false, erro: 'Período inválido' }, 400)
    if (diasEntre(ini, fim) > 400) return json({ ok: false, erro: 'Período máximo: 400 dias' }, 400)
    const modo = MODOS.includes(b.cmp) ? String(b.cmp) : 'ant'
    const rede = UUID.test(String(b.rede || '')) ? String(b.rede) : null
    const loja = UUID.test(String(b.loja || '')) ? String(b.loja) : null
    const secao = b.secao ? String(b.secao).slice(0, 80) : null
    const prod = /^[0-9A-Za-z._-]{1,30}$/.test(String(b.prod || '')) ? String(b.prod) : null
    const p = pares(ini, fim, modo)

    const out = await sql.begin('read only', async (tx: any) => {
      const [res] = await tx`
        with lj as (
          select l.id, l.nome, l.cidade, l.codtab_sankhya, l.rede_id, coalesce(r.nome,'Sem rede') rede
          from freezestock_lojas l left join freezestock_redes r on r.id = l.rede_id
          where (${rede}::uuid is null or l.rede_id = ${rede}::uuid) and (${loja}::uuid is null or l.id = ${loja}::uuid)
        ),
        pr as (
          select distinct on (codtab, codigo) codtab, codigo, preco
          from freezestock_tabela_preco order by codtab, codigo, dtvigor desc nulls last, nutab desc nulls last
        ),
        mv as materialized (
          select m.loja_id, m.produto_id, (m.data_hora at time zone 'America/Fortaleza')::date dia, m.quantidade q, coalesce(m.valor,0) valor
          from freezestock_movimentacoes m join lj on lj.id = m.loja_id
          where not m.anulada and m.tipo = 'venda'
        ),
        bruto as materialized (
          select * from mv
          union all
          select h.loja_id, h.produto_id, h.data, h.quantidade, coalesce(h.valor,0)
          from freezestock_vendas_historico h join lj on lj.id = h.loja_id
          left join (select distinct loja_id, dia from mv) x on x.loja_id = h.loja_id and x.dia = h.data
          where x.loja_id is null
        ),
        envio0 as materialized (select loja_id, dia, sum(valor) valor from bruto group by 1,2 having sum(valor) > 0),
        med as (select loja_id, percentile_cont(0.5) within group (order by valor) md from envio0 group by 1),
        envio as materialized (
          select e.loja_id, e.dia, e.valor, md, (md < 500 or (e.valor <= md * 4 and e.valor >= md * 0.1)) normal
          from envio0 e join med using (loja_id)
        ),
        par as materialized (
          select e.loja_id, x.d, x.r, count(*) over (partition by e.loja_id, x.d) k
          from unnest(${p.d}::date[], ${p.r}::date[]) x(d, r)
          join envio e on e.dia = x.d and e.normal
          join envio e2 on e2.loja_id = e.loja_id and e2.dia = x.r and e2.normal
        ),
        tudo as materialized (
          select b.loja_id, b.dia, p.codigo, p.descricao, upper(coalesce(nullif(trim(p.unidade_medida),''),'UN')) un,
                 coalesce(d.nm_secao,'SEM SEÇÃO') secao, coalesce(d.nm_grupo,'SEM GRUPO') grupo,
                 b.q, b.valor, coalesce(b.q * pr.preco, 0) rec, (pr.preco is not null) tem_preco
          from bruto b join lj on lj.id = b.loja_id
          join freezestock_produtos p on p.id = b.produto_id
          left join dim_produto d on d.referencia = 'S' || p.codigo
          left join pr on pr.codtab = lj.codtab_sankhya and pr.codigo = p.codigo
          where (${secao}::text is null or coalesce(d.nm_secao,'SEM SEÇÃO') = ${secao}::text)
            and (${prod}::text is null or p.codigo = ${prod}::text)
        ),
        v as materialized (
          select t.*, (c.loja_id is not null) par
          from tudo t left join (select distinct loja_id, d from par) c on c.loja_id = t.loja_id and c.d = t.dia
          where t.dia between ${ini}::date and ${fim}::date
        ),
        a as materialized (
          select t.loja_id, par.d dia, t.codigo, t.descricao, t.un, t.secao, t.grupo, t.q / par.k q, t.valor / par.k valor, t.rec / par.k rec
          from tudo t join par on par.loja_id = t.loja_id and par.r = t.dia
        ),
        u as materialized (
          select loja_id, dia, codigo, descricao, un, secao, grupo, valor, q, rec,
                 case when par then valor else 0 end cv, case when par then q else 0 end cq, case when par then rec else 0 end cr, 0::numeric av, 0::numeric aq, 0::numeric ar, true at from v
          union all
          select loja_id, dia, codigo, descricao, un, secao, grupo, 0, 0, 0, 0, 0, 0, valor, q, rec, false from a
        )
        select json_build_object(
          'tot', (select json_build_object('valor', round(sum(valor),2), 'vol', round(sum(q),3), 'rec', round(sum(rec),2), 'n', count(*),
                   'dias', count(distinct dia), 'lojas', count(distinct loja_id), 'prods', count(distinct codigo),
                   'sem_preco', count(*) filter (where not tem_preco), 'ult', max(dia)) from v),
          'comp', (select json_build_object('valor', round(sum(cv),2), 'vol', round(sum(cq),3), 'rec', round(sum(cr),2)) from u),
          'ant', (select json_build_object('valor', round(sum(av),2), 'vol', round(sum(aq),3), 'rec', round(sum(ar),2)) from u),
          'par', (select json_build_object('dias', count(distinct d), 'lojas', count(distinct loja_id), 'loja_dias', count(distinct (loja_id, d)), 'ini', min(d), 'fim', max(d), 'ref_ini', min(r), 'ref_fim', max(r),
                   'fds', count(distinct d) filter (where extract(isodow from d) = 7), 'ref_fds', count(distinct r) filter (where extract(isodow from r) = 7),
                   'sab', count(distinct d) filter (where extract(isodow from d) = 6), 'ref_sab', count(distinct r) filter (where extract(isodow from r) = 6)) from par),
          'serie', (select coalesce(json_agg(x order by x.dia),'[]') from (select dia, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec,
                     count(distinct loja_id) filter (where at) lojas, round(sum(cv),2) comp, round(sum(av),2) ant from u group by dia) x),
          'lojas', (select coalesce(json_agg(x order by x.valor desc),'[]') from (
                     select lj.id, lj.nome, lj.rede, lj.cidade, g.*, e.dias, e.ult, coalesce(c.n,0) dias_comp from lj join (
                       select loja_id, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec, count(distinct codigo) filter (where at) prods,
                              round(sum(cv),2) comp, round(sum(av),2) ant from u group by 1) g on g.loja_id = lj.id
                     left join (select loja_id, count(*) dias, max(dia) ult from envio where dia between ${ini}::date and ${fim}::date group by 1) e on e.loja_id = lj.id
                     left join (select loja_id, count(distinct d) n from par group by 1) c on c.loja_id = lj.id) x),
          'produtos', (select coalesce(json_agg(x order by x.valor desc),'[]') from (
                     select codigo, max(descricao) descricao, max(un) un, max(secao) secao, max(grupo) grupo, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec,
                            count(distinct loja_id) filter (where at) lojas, round(sum(cv),2) comp, round(sum(av),2) ant, round(sum(cq),3) comp_vol, round(sum(aq),3) ant_vol from u group by codigo) x),
          'redes', (select coalesce(json_agg(x order by x.valor desc),'[]') from (select lj.rede, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec,
                     count(distinct loja_id) filter (where at) lojas, round(sum(cv),2) comp, round(sum(av),2) ant from u join lj on lj.id = u.loja_id group by 1) x),
          'secoes', (select coalesce(json_agg(x order by x.valor desc),'[]') from (select secao, round(sum(valor),2) valor, round(sum(q),3) vol, round(sum(rec),2) rec, round(sum(cv),2) comp, round(sum(av),2) ant from u group by secao) x),
          'unidades', (select coalesce(json_agg(x order by x.vol desc),'[]') from (select un, round(sum(q),3) vol from v group by un) x),
          'semana', (select coalesce(json_agg(x order by x.dow),'[]') from (select extract(isodow from dia)::int dow, round(sum(valor),2) valor, count(distinct dia) dias from v group by 1) x),
          'fora', (select coalesce(json_agg(x order by x.loja, x.dia),'[]') from (select lj.nome loja, e.dia, round(e.valor,2) valor, round(e.md::numeric,2) normal from envio e join lj on lj.id = e.loja_id
                     where not e.normal and (e.dia between ${ini}::date and ${fim}::date or e.dia = any(${p.r}::date[]))) x),
          'meses', (select coalesce(json_agg(x order by x.mes, x.nivel),'[]') from (
                     select to_char(t.dia,'YYYY-MM') mes, case when grouping(lj.rede)=1 then 'total' when grouping(lj.id)=1 then 'rede' else 'loja' end nivel, lj.rede, lj.nome loja,
                            round(sum(t.valor),2) valor, round(sum(t.valor) filter (where e.normal),2) valor_n, count(distinct t.dia) dias, count(distinct t.dia) filter (where e.normal) dias_n,
                            min(t.dia) ini, max(t.dia) fim
                     from (select loja_id, dia, sum(valor) valor from tudo group by 1,2) t join lj on lj.id = t.loja_id join envio e on e.loja_id = t.loja_id and e.dia = t.dia
                     group by grouping sets ((1), (1, lj.rede), (1, lj.rede, lj.id, lj.nome))) x)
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
    return json({ ok: true, ini, fim, cmp: modo, ref_ini: p.r.length ? p.r.reduce((m, x) => x < m ? x : m) : null, ref_fim: p.r.length ? p.r.reduce((m, x) => x > m ? x : m) : null, ...out })
  } catch (e) {
    return json({ ok: false, erro: String(e).slice(0, 300) }, 500)
  }
})
