/**
 * Nome da empresa (clínica) no Supabase GERAL da MD.IA (tabela `companies`), só para os logs ficarem legíveis.
 * É o único uso do projeto geral. Best-effort: qualquer falha é ignorada.
 */
export async function lookupCompanyName(contaId: string, supabaseUrl: string, serviceKey: string): Promise<string | undefined> {
  if (!supabaseUrl || !serviceKey || !contaId) return undefined;
  try {
    const url = `${supabaseUrl.replace(/\/$/, '')}/rest/v1/companies?companyId=eq.${encodeURIComponent(contaId)}&select=name&limit=1`;
    const res = await fetch(url, {
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const rows = (await res.json()) as Array<{ name?: string }>;
    return rows[0]?.name;
  } catch {
    return undefined;
  }
}
