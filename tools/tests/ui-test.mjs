// End-to-end check in headless Chrome: home screen, garage, presets, multi-touch pedals, cameras.
// Needs a static server on :8765 (python3 -m http.server 8765) and a Chrome binary (CHROME env).
import { launch, sleep } from './cdp.mjs';
const OUT = process.env.OUT || '/tmp';
const b = await launch({ chrome: process.env.CHROME });
const ok = (c, msg) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${msg}`); if (!c) process.exitCode = 1; };
try {
  if (process.env.LOWGFX) {
    await b.send('Page.navigate', { url: 'http://127.0.0.1:8765/manifest.json' });
    await b.evaluate(`localStorage.setItem('charger.settings', JSON.stringify({ gfx: 'low', tiltV: 5, tcsLevelV: 1 }))`);
  }
  await b.send('Page.navigate', { url: 'http://127.0.0.1:8765/index.html?t=' + Date.now() });
  await sleep(2500);
  ok(await b.evaluate(`document.getElementById('pregame').classList.contains('show')`), 'pre-game garage shows');
  ok(await b.evaluate(`!document.getElementById('pg-bars') && !document.querySelector('#pregame canvas#g-dyno') && !document.querySelector('#pregame .pg-bar')`), 'no dyno / performance-bar widget on the home screen');
  ok(await b.evaluate(`document.getElementById('pg-build').textContent`) === 'BUILD 17', 'shows BUILD 17');
  await b.shot(`${OUT}/01-home.png`);

  // Engine builder: 8 gears, TF direct, billet, AWD split
  await b.evaluate(`document.getElementById('pg-engine').click()`);
  await sleep(600);
  ok(await b.evaluate(`document.getElementById('garage').classList.contains('show')`), 'engine builder opens');
  await b.evaluate(`[...document.querySelectorAll('#garage .g-segrow')].find(r => r.textContent.startsWith('Forward gears')).querySelector('button[data-v="8"]').click()`);
  await sleep(200);
  ok(await b.evaluate(`[...document.querySelectorAll('#garage .g-ratios .g-slider')].filter(r => r.style.display !== 'none').length`) === 9, '8 ratio sliders + final drive visible for an 8-speed');
  ok(await b.evaluate(`/8-speed/.test(document.getElementById('garage').textContent)`), 'gearbox info says 8-speed');
  await b.evaluate(`[...document.querySelectorAll('#garage .g-segrow')].find(r => r.textContent.startsWith('Reinforcement')).querySelector('button[data-v="true"]').click()`);
  await b.evaluate(`[...document.querySelectorAll('#garage .g-segrow')].find(r => r.textContent.startsWith('Layout')).querySelector('button[data-v="AWD"]').click()`);
  await sleep(400);
  ok(await b.evaluate(`/60,000 Nm/.test(document.getElementById('garage').textContent)`), 'billet rating 60,000 Nm shown');
  ok(await b.evaluate(`[...document.querySelectorAll('#garage .g-slider')].some(r => r.textContent.includes('AWD split') && r.style.display !== 'none')`), 'AWD split slider visible after AWD swap');
  await sleep(500);
  ok(await b.evaluate(`document.querySelectorAll('#garage .pg-bar').length`) === 5, 'performance bars live in the engine builder');
  await b.shot(`${OUT}/02-garage.png`);
  await b.evaluate(`document.querySelector('#garage .g-body').scrollTop = 2000`);
  await sleep(200);
  await b.shot(`${OUT}/02b-garage-scrolled.png`);
  // Top Fuel engine swap → direct drive, 1 gear
  await b.evaluate(`[...document.querySelectorAll('#garage .g-swap')].find(x => x.textContent.includes('Top Fuel')).click()`);
  await sleep(300);
  ok(await b.evaluate(`/TF Direct|direct-drive/.test(document.getElementById('garage').textContent) && /1<\\/b>-speed/.test(document.getElementById('garage').innerHTML)`), 'Top Fuel swap fits the direct-drive slipper (1-speed)');
  // back to home and save a preset
  await b.evaluate(`document.getElementById('g-back').click()`);
  await sleep(300);
  await b.evaluate(`window.prompt = () => 'Test build'; document.querySelector('.pg-psave').click()`);
  await sleep(200);
  ok(await b.evaluate(`document.querySelectorAll('.pg-preset').length`) >= 1, 'full-car preset saved');
  await b.shot(`${OUT}/03-home-preset.png`);

  // Race (classic track, Charger, factory build)
  await b.evaluate(`localStorage.removeItem('charger.build'); document.querySelector('#pg-tracks [data-id="classic"]').click(); document.querySelector('#pg-cars [data-id="charger"]').click()`);
  await b.evaluate(`document.getElementById('pg-race').click()`);
  for (let i = 0; i < 40 && !(await b.evaluate(`!!(window.__game && window.__game.vehicle)`)); i++) await sleep(500);
  await sleep(1500);
  ok(await b.evaluate(`!!window.__game.vehicle`), 'race world built');
  ok(await b.evaluate(`Math.abs(window.__game.track.half - 10) < 0.01`), 'classic track is 20 m wide');

  // ---- Multi-touch pedals (synthetic TouchEvents with real identifiers)
  const T = `
    const mk = (el, id, x, y) => new Touch({ identifier: id, target: el, clientX: x, clientY: y });
    const fire = (el, type, changed, touches) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, changedTouches: changed, touches, targetTouches: touches.filter(t => t.target === el) }));
    const gas = document.getElementById('pedal-gas'), brake = document.getElementById('pedal-brake'), wheel = document.getElementById('touchwheel');
    const rg = gas.getBoundingClientRect(), rb = brake.getBoundingClientRect();
    const P = () => ({ ...window.__game.controls.pedals });
  `;
  const r1 = await b.evaluate(`(() => { ${T}
    const g1 = mk(gas, 11, rg.left + rg.width / 2, rg.top + rg.height * 0.1);
    const b1 = mk(brake, 12, rb.left + rb.width / 2, rb.top + rb.height * 0.8);
    fire(gas, 'touchstart', [g1], [g1]);
    fire(brake, 'touchstart', [b1], [g1, b1]);
    const held = P();
    // gas finger slides far outside the pedal, then both lift
    const g2 = mk(gas, 11, 40, 40);
    fire(gas, 'touchmove', [g2], [g2, b1]);
    const slid = P();
    fire(gas, 'touchend', [g2], [b1]);
    fire(brake, 'touchend', [b1], []);
    return { held, slid, after: P() };
  })()`);
  ok(r1.held.gas > 0.8 && r1.held.brake > 0.5, `gas + brake held together (${r1.held.gas.toFixed(2)}, ${r1.held.brake.toFixed(2)})`);
  ok(r1.after.gas === 0 && r1.after.brake === 0, 'both pedals back to 0 % after lifting (finger slid off the pedal first)');
  const r2 = await b.evaluate(`(() => { ${T}
    const g1 = mk(gas, 21, rg.left + rg.width / 2, rg.top + rg.height * 0.2);
    fire(gas, 'touchstart', [g1], [g1]);
    const held = P().gas;
    // the touchend for finger 21 is LOST; a later touch elsewhere (steering) no longer lists it
    const w = mk(wheel, 22, 200, 300);
    fire(document.body, 'touchstart', [w], [w]);
    return { held, after: P().gas };
  })()`);
  ok(r2.held > 0.5 && r2.after === 0, `lost touchend healed by the next touch (gas ${r2.held.toFixed(2)} → ${r2.after})`);
  const r3 = await b.evaluate(`(() => { ${T}
    const g1 = mk(gas, 31, rg.left + rg.width / 2, rg.top + rg.height * 0.2);
    const b1 = mk(brake, 32, rb.left + rb.width / 2, rb.top + rb.height * 0.5);
    fire(gas, 'touchstart', [g1], [g1]); fire(brake, 'touchstart', [b1], [g1, b1]);
    const held = P();
    window.dispatchEvent(new Event('blur'));
    return { held, after: P() };
  })()`);
  ok(r3.held.gas > 0 && r3.held.brake > 0 && r3.after.gas === 0 && r3.after.brake === 0, 'window blur releases every pedal');
  const r4 = await b.evaluate(`(() => { ${T}
    const g1 = mk(gas, 41, rg.left + rg.width / 2, rg.top + rg.height * 0.2);
    fire(gas, 'touchstart', [g1], [g1]);
    const held = P().gas;
    fire(gas, 'touchcancel', [g1], []);
    return { held, after: P().gas };
  })()`);
  ok(r4.held > 0 && r4.after === 0, 'touchcancel releases the pedal');
  // Mouse: press on the brake, release over a different element
  const rb = await b.evaluate(`(() => { const r = document.getElementById('pedal-brake').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rb[0], y: rb[1], button: 'left', clickCount: 1 });
  const mHeld = await b.evaluate(`window.__game.controls.pedals.brake`);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 50, button: 'left' });
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 400, y: 50, button: 'left', clickCount: 1 });
  const mAfter = await b.evaluate(`window.__game.controls.pedals.brake`);
  ok(mAfter === 0, `mouse released off the pedal → brake 0 (held ${(+mHeld).toFixed(2)})`);
  // Real CDP touch input: two fingers, release in reverse order
  const rg = await b.evaluate(`(() => { const r = document.getElementById('pedal-gas').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height * 0.15]; })()`);
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rg[0], y: rg[1], id: 1 }] });
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rg[0], y: rg[1], id: 1 }, { x: rb[0], y: rb[1], id: 2 }] });
  const cHeld = await b.evaluate(`({ ...window.__game.controls.pedals })`);
  await b.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 60, y: 60, id: 1 }, { x: rb[0], y: rb[1], id: 2 }] });
  await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: rb[0], y: rb[1], id: 2 }] });
  await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const cAfter = await b.evaluate(`({ ...window.__game.controls.pedals })`);
  ok(cHeld.gas > 0.5 && cHeld.brake > 0.3 && cAfter.gas === 0 && cAfter.brake === 0, `real touch input: held ${JSON.stringify(cHeld)} → released ${JSON.stringify(cAfter)}`);

  // Cameras
  const cams = [];
  for (let i = 0; i < 5; i++) {
    cams.push(await b.evaluate(`document.getElementById('cam-label').textContent`));
    await b.shot(`${OUT}/04-cam-${i}.png`);
    await b.evaluate(`document.getElementById('btn-cam').click()`);
    await sleep(400);
  }
  ok(['CHASE', 'NEAR', 'COCKPIT', 'HOOD', 'BUMPER'].every(c => cams.includes(c)), `camera cycle: ${cams.join(' → ')}`);
  ok(await b.evaluate(`document.querySelectorAll('#tyrebar .ty').length === 2 && /°/.test(document.getElementById('tyrebar').textContent)`), 'tyre temperature / grip HUD present');
  ok(await b.evaluate(`!!window.__game.car.rotorMats && window.__game.car.brakeGlow.length === 2`), 'brake discs and brake-light glow built');
} catch (e) {
  console.log('FAIL  exception: ' + e.message);
  process.exitCode = 1;
} finally {
  const errs = b.logs.filter(l => /exception|\[error\]/.test(l));
  console.log(errs.length ? 'Console errors:\n' + errs.join('\n') : 'No console errors');
  if (errs.length) process.exitCode = 1;
  b.close();
}
