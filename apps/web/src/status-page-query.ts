import { useSearchParams } from "react-router-dom";

/** Dashboard deep links and browser back/forward share the same list filter state. */
export function useStatusPageQuery(allowed: readonly string[], fallback = "") {
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get("status") ?? fallback;
  const status = rawStatus === "" || allowed.includes(rawStatus) ? rawStatus : fallback;
  const rawPage = params.get("page") ?? "1";
  const page = /^[1-9]\d{0,5}$/.test(rawPage) && Number(rawPage) <= 100000 ? Number(rawPage) : 1;
  return {
    status, page,
    setStatus: (value: string) => setParams({ status: value, page: "1" }),
    setPage: (value: number) => setParams({ status, page: String(value) }),
  };
}
