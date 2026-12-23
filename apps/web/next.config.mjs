/** @type {import('next').NextConfig} */
export default {
  // A API não tem CORS: o browser chama /api/* e o Next faz proxy p/ a API.
  async rewrites() {
    const apiUrl = process.env.API_URL ?? 'http://localhost:3001';
    return [{ source: '/api/:path*', destination: `${apiUrl}/:path*` }];
  },
};
