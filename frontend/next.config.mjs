export default process.env.NEXT_PUBLIC_APP_MODE === "cloud"
  ? { output: "export", devIndicators: false }
  : {
      devIndicators: false,
      // Let the API enforce its 180-second local generation deadline.
      experimental: { proxyTimeout: 200_000 },
      async rewrites() {
        return [
          {
            source: "/api/health",
            destination: "http://127.0.0.1:8000/health",
          },
          {
            source: "/api/v1/:path*",
            destination: "http://127.0.0.1:8000/api/v1/:path*",
          },
        ];
      },
    };
