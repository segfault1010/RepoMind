export default {
  fetch(request) {
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405 });
    return Response.redirect("https://getrepomind.pages.dev/", 308);
  },
};
