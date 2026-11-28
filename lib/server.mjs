import { buildApp } from './http.mjs';

const dataDir = process.env.DIRECTPAY_DATA_DIR ?? new URL('../.data/', import.meta.url).pathname;
const port = Number(process.env.PORT ?? 3000);

const { server } = await buildApp(dataDir);
server.listen(port, () => {
  console.log(JSON.stringify({
    service: 'direct-pay-guarantee',
    port,
    dataDir,
    startedAt: new Date().toISOString(),
  }));
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
