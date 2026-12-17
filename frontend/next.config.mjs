export default {
  async rewrites() {
    return [
      { source: "/api/health", destination: "http://127.0.0.1:8000/health" },
      {
        source: "/api/v1/:path*",
        destination: "http://127.0.0.1:8000/api/v1/:path*",
      },
    ];
  },
};
