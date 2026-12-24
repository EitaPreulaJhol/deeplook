// Sandbox automatico no envio: a configuracao do admin (some com o sandbox desligado, os tipos so
// com ele ligado), a posicao na fila na ficha da amostra e o botao que reinicia o Windows.
import { chromium } from 'playwright';

import { createState, ORIGIN, OUT, runningSandbox, setupMock, watchErrors } from './mock-api.mjs';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const state = createState({ loggedIn: true });
await setupMock(context, state);
const page = await context.newPage();
watchErrors(page);

let failures = 0;
const expect = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FALHA'} ${label}${detail ? ` (${detail})` : ''}`);
};

const enabled = page.locator('#sandbox-auto-enabled');
await page.goto(ORIGIN + '/admin?tab=settings', { waitUntil: 'networkidle' });
expect('sandbox desligado: sem a seção', (await enabled.count()) === 0);
state.sandboxAutoAvailable = true;
await page.reload({ waitUntil: 'networkidle' });
expect('desligado de fábrica, com os tipos travados', !(await enabled.isChecked()) && (await page.locator('#sandbox-auto-programs').isDisabled()));
await page.locator('label[for="sandbox-auto-enabled"]').click();
await page.waitForFunction(() => !document.querySelector('#sandbox-auto-documents').disabled);
await page.locator('label[for="sandbox-auto-documents"]').click();
await page.waitForFunction(() => document.querySelector('#sandbox-auto-documents').checked);
await page.locator('label[for="sandbox-auto-profile-win11"]').click();
await page.waitForFunction(() => document.querySelector('#sandbox-auto-profile-win11').checked);
await page.locator('#sandbox-auto-slots').selectOption('2');
await page.waitForFunction(() => document.querySelector('#sandbox-auto-slots').value === '2');
expect(
  'cada escolha é gravada',
  JSON.stringify(state.sandboxAuto) ===
    JSON.stringify({ enabled: true, minutes: 5, slots: 2, programs: true, scripts: true, documents: true, reboot: false, profiles: ['win11'] }),
  JSON.stringify(state.sandboxAuto),
);
expect('a fila aparece', (await page.locator('body').innerText()).includes('2 amostra(s) na fila.'));
await enabled.scrollIntoViewIfNeeded();
await page.screenshot({ path: `${OUT}/sandbox-auto-admin.png` });

state.sandboxAutoPosition = 3;
await page.goto(ORIGIN + '/entries/e1?tab=analise', { waitUntil: 'networkidle' });
expect('posição na fila na ficha', (await page.locator('body').innerText()).includes('Na fila do sandbox automático (posição 3)'));

state.sandboxAutoPosition = null;
state.sandboxes.e1 = { ...runningSandbox('e1', 40), auto: true, autoRun: 'DONE' };
await page.reload({ waitUntil: 'networkidle' });
const reboot = page.locator('button', { hasText: 'Reiniciar o Windows' });
await reboot.first().click();
await page.locator('.hpsm-modal__box button', { hasText: 'Reiniciar o Windows' }).click();
await page.waitForTimeout(300);
expect('reiniciar pede confirmação e vai à API', state.rebootRequests?.length === 1, JSON.stringify(state.rebootRequests));
await page.screenshot({ path: `${OUT}/sandbox-auto-ficha.png` });

// Amostra de Linux: o dialogo parte do template Linux e some com o que e so do Windows.
state.sandboxes.e1 = undefined;
state.sandboxSampleOs = 'linux';
state.sandboxApiMonitor = true;
state.sandboxProfiles = [
  { id: 'dell', active: true, os: 'windows' },
  { id: 'linux-ubuntu', active: false, os: 'linux' },
];
await page.evaluate(() => localStorage.setItem('dl.sandbox.autoRun', 'true'));
await page.goto(ORIGIN + '/entries/e1', { waitUntil: 'networkidle' });
await page.locator('.hpsm-toolbar button', { hasText: 'Abrir ambiente isolado' }).click();
const dialog = page.locator('dialog.dl-launch-dialog');
await dialog.waitFor();
const profile = dialog.locator('select#sandbox-profile-e1');
await profile.waitFor();
expect('amostra de Linux: o template Linux escolhido', (await profile.inputValue()) === 'linux-ubuntu');
expect(
  'sem as opções do Windows',
  (await dialog.locator('#sandbox-interact-e1').count()) === 0 && (await dialog.locator('#sandbox-apimon-e1').count()) === 0 && (await dialog.innerText()).includes('Reiniciar o Linux durante a análise'),
);
await dialog.screenshot({ path: `${OUT}/sandbox-iniciar-linux.png` });
await profile.selectOption('dell');
expect('trocado para o Windows, elas voltam', (await dialog.locator('#sandbox-interact-e1').count()) === 1 && (await dialog.locator('#sandbox-apimon-e1').count()) === 1);
await page.keyboard.press('Escape');
// Um link abre no navegador da VM: sem argumentos nem dump, com o navegador e o pais.
state.sandboxSampleOs = 'windows';
await page.goto(ORIGIN + '/entries/e2', { waitUntil: 'networkidle' });
await page.locator('.hpsm-toolbar button', { hasText: 'Abrir ambiente isolado' }).click();
await dialog.waitFor();
expect('link: sem as opções de programa', (await dialog.locator('#sandbox-args-e2').count()) === 0 && (await dialog.locator('#sandbox-autorun-e2').count()) === 0 && (await dialog.innerText()).includes('O link abre sozinho'));
await dialog.locator('#sandbox-browser-e2').selectOption('chrome');
await dialog.locator('#sandbox-locale-e2').selectOption('pt-BR');
await dialog.screenshot({ path: `${OUT}/sandbox-iniciar-link.png` });
await dialog.locator('button', { hasText: 'Iniciar ambiente' }).click();
await page.waitForTimeout(500);
const opened = state.sandboxOpens?.at(-1)?.body ?? {};
expect('link: aberto com o navegador e o país', opened.autoRun === true && opened.browser === 'chrome' && opened.locale === 'pt-BR' && opened.args === undefined, JSON.stringify(opened));

await browser.close();
console.log(failures ? `sandbox automático: ${failures} falha(s)` : 'sandbox automático: tudo ok');
process.exit(failures ? 1 : 0);
