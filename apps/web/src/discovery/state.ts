export function directoryQuery(search: string) {
  const query = new URLSearchParams(search);
  for (const key of query.keys()) if (!["page", "pageSize"].includes(key) || query.getAll(key).length !== 1) throw new Error("Перевірте параметри сторінки магазинів.");
  const number = (key: string, fallback: number, maximum: number) => {
    const raw = query.get(key);
    if (raw === null) return fallback;
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) throw new Error("Некоректний номер сторінки або кількість магазинів.");
    return Number(raw);
  };
  return { page: number("page", 1, 100000), pageSize: number("pageSize", 24, 48) };
}

export const directoryHref = (page: number, pageSize: number) => `/stores?${new URLSearchParams({ page: String(page), pageSize: String(pageSize) })}`;
