const site = "https://getrepomind.pages.dev";
const upstream = "https://repomind-app.repomind-labs.workers.dev";

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.origin !== site) return new Response(null, { status: 404 });
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.headers.get("Origin") !== site
    )
      return new Response(null, { status: 403 });
    const headers = new Headers(request.headers);
    headers.delete("Host");
    headers.set("X-RepoMind-Site", site);
    if (headers.get("Origin") === site) headers.set("Origin", upstream);
    const response = await fetch(upstream + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
    });
    const location = response.headers.get("Location");
    if (!location?.startsWith(upstream + "/")) return response;
    const result = new Response(response.body, response);
    result.headers.set("Location", site + location.slice(upstream.length));
    return result;
  },
};
