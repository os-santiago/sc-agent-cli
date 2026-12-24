export async function send(url: string, body: Record<string, unknown>, headers: Record<string, string>) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return res.json();
}
