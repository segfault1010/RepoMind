const site = "https://getrepomind.pages.dev";
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== site) return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/api/")) return env.WORKSPACE.fetch(request);
    return env.ASSETS.fetch(request);
  },
};
