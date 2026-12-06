import { config } from './config';
import { log } from './log';
import { QemuRunner } from './qemu';
import { createServer } from './server';

async function main(): Promise<void> {
  const runner = new QemuRunner();
  const server = await createServer(runner);
  server.listen(config.port, config.host, () => {
    log.info(
      `API de controle em http://${config.host}:${config.port} ` +
        `(perfil ${config.profile}, node ${config.node}, template ${config.templateVmid})`,
    );
    log.info(
      `dados em ${config.dataDir}; template ${config.templatePath}; ` +
        `KVM=${process.env.QEMU_ACCEL ?? 'kvm'}; captura=${config.capture ? 'on' : 'off'}`,
    );
  });
  const shutdown = (signal: string) => {
    log.info(`${signal}: encerrando`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  log.error('falha ao subir o runner', err);
  process.exit(1);
});
