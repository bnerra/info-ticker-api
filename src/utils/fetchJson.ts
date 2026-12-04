export async function fetchJson<T = any>(url: string): Promise<T> {
  const response = await fetch(url)

  if (!response.ok) {
    throw new Error(`Request failed (${response.status}): ${url}`)
  }

  return response.json() as Promise<T>
}
