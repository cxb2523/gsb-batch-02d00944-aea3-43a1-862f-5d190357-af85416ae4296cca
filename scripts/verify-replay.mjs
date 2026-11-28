import { chromium } from 'playwright';

// Tur geçişi / efekt izolasyonu kabul testleri:
//   1. Normal replay: yeni yılanın partikülleri GEÇERLİ skin efektine göre
//   2. Ölüm -> menü (resetRound) -> yeni tur: eski efektlerden artık yok
//   3. Market efekti takılı -> kaldırılınca skin efektine düşer (replay dahil)
//   4. Düşük kalite: partikül YOK; ölüm damlası sayısı/kütlesi değişmez
//   5. Ardışık 12 replay: konsol temiz, partikül/sayaç sınırsız büyümez
//   6. Kare bütçesi her kare başında yeniden hesaplanır (eski turdan devir yok)
//
// Teşhis `window.__diag()` üzerinden okunur: main.ts'teki bu kanca modül
// örneklerini uygulamayla PAYLAŞIR (dinamik import kimlik sorunu yok).
const b = await chromium.launch();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  [OK]   ' : '  [HATA] ') + msg);
  if (!cond) fail++;
};
function watch(p) {
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror:' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push('console:' + m.text()); });
  return errs;
}
async function hazirla(p, { own = [], eqFx = '', skin = 0, quality = 'high', fx = 'auto' } = {}) {
  await p.goto('http://localhost:5173', { waitUntil: 'load' });
  await p.evaluate(([own, eqFx, skin, quality, fx]) => {
    localStorage.clear();
    localStorage.setItem('snakez.meta', JSON.stringify({
      xp: 0, coins: 5000, xb: 0, cb: 0, runs: 0, own, eqFx, eqName: '', eqFrame: '',
    }));
    localStorage.setItem('snakez.skin', String(skin));
    localStorage.setItem('snakez.quality', quality);
    localStorage.setItem('snakez.fx', fx);
  }, [own, eqFx, skin, quality, fx]);
  await p.goto('http://localhost:5173', { waitUntil: 'load' });
  await p.waitForSelector('.mn-go', { timeout: 8000 });
  await sleep(900);
  await p.fill('[data-name]', 'Efekt');
  await p.press('[data-name]', 'Enter');
  await sleep(600);
}

/* ── 1) Normal replay: yeni yılanın partikülleri skin efektine göre ──── */
console.log('\n== 1. Normal replay: skin efekti yeni yılana geçer ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:bluedragon'], skin: 22 });
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    const tick = () => { for (let i = 0; i < 6; i++) window.advanceTime(120); };
    tick();
    const ilk = window.__diag();
    const eskiId = g.me.id;
    g.replay();
    const dogum = window.__diag();
    tick();
    const sonra = window.__diag();
    return { ilk, eskiId, yeniId: g.me.id, dogum, sonra };
  });
  ok(r.ilk.skin === 22, `oyun Blue Dragon skiniyle basladi (${r.ilk.skin})`);
  ok(r.ilk.parts > 0, `ilk turda skin partikulu var (${r.ilk.parts})`);
  ok(!r.ilk.hasShopFx && !r.dogum.hasShopFx, 'market efekti takili degil (skin efekti kaynagi)');
  ok(r.yeniId !== r.eskiId && r.sonra.meAlive, 'replay yeni yilan uretti');
  ok(r.dogum.parts === 0, `yeni yilan partikulsuz dogdu (${r.dogum.parts})`);
  ok(r.sonra.parts > 0, `yeni yilan skin efektine gore partikul uretiyor (${r.sonra.parts})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

/* ── 2) Ölüm -> menü -> yeni tur: artık yok ──────────────────────────── */
console.log('\n== 2. Olum -> menu -> yeni tur: eski efektler sifir ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:redwolf'], skin: 19 });
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    for (let i = 0; i < 6; i++) window.advanceTime(120);
    const oncesi = window.__diag();
    const eski = g.me;
    g.kill(eski, 0);
    window.advanceTime(200);
    const olum = window.__diag();
    g.resetRound();
    const menude = window.__diag();
    g.play('Efekt', 19);
    const yeniBas = window.__diag();
    const yeniN = window.__diag().parts;
    for (let i = 0; i < 6; i++) window.advanceTime(120);
    return { oncesi, olum, menude, yeniBas, yeniN, sonra: window.__diag(), meVar: !!g.me };
  });
  ok(r.oncesi.parts > 0, `olum oncesi partikul vardi (${r.oncesi.parts})`);
  ok(r.olum.shocks >= 1, `olum soku olustu (${r.olum.shocks})`);
  ok(r.menude.shocks === 0 && r.menude.bursts === 0 && r.menude.flying === 0 && r.menude.flyingPool === 0,
    `menude tum gecici listeler bos (${JSON.stringify({ s: r.menude.shocks, b: r.menude.bursts, f: r.menude.flying, p: r.menude.flyingPool })})`);
  ok(!r.menude.meAlive && r.menude.parts === 0, 'eski yilan sahneden alindi, partikul havuzu bos');
  ok(r.yeniBas.shocks === 0 && r.yeniBas.flyingPool === 0 && r.yeniBas.parts === 0,
    `yeni tur temiz basladi (sok:${r.yeniBas.shocks} pool:${r.yeniBas.flyingPool} part:${r.yeniBas.parts})`);
  ok(r.meVar && r.yeniBas.meAlive, 'yeni oyuncu canli');
  ok(r.sonra.parts > 0, `yeni turda efekt yeniden calisiyor (${r.sonra.parts})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

/* ── 3) Market efekti onceligi + kaldirinca skin efektine dusme ─────── */
console.log('\n== 3. Market efekti > skin efekti; kaldirinca skin efektine donus ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:bluedragon', 'fx:sparkle'], eqFx: 'sparkle', skin: 22 });
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    for (let i = 0; i < 5; i++) window.advanceTime(120);
    const takili = window.__diag();
    g.replay();
    for (let i = 0; i < 5; i++) window.advanceTime(120);
    const replaySonrasi = window.__diag();
    // Kaldir (Meta.doS hop 'off:fx' bunu cagirir).
    g.setShopFx(null);
    const kaldirinca = window.__diag();
    for (let i = 0; i < 6; i++) window.advanceTime(120);
    return { takili, replaySonrasi, kaldirinca, sonra: window.__diag() };
  });
  ok(r.takili.shopFx && r.takili.hasShopFx, 'market efekti yilan uzerinde (sparkle)');
  ok(r.replaySonrasi.shopFx && r.replaySonrasi.hasShopFx, 'replay sonrasi yeni yilan market efektini koruyor');
  ok(!r.kaldirinca.hasShopFx, 'market efekti kaldirilinca bag silindi -> skin efekti devreye girer');
  ok(r.sonra.parts > 0, `kaldirildiktan sonra skin partikulu uretiliyor (${r.sonra.parts})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

/* ── 3b) Gercek Market UI: TAKILI · Cikar -> skin efektine dusus ─────── */
console.log('\n== 3b. Market UI uzerinden efekti cikarma ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:bluedragon', 'fx:sparkle'], eqFx: 'sparkle', skin: 22 });
  // Olet ki marketten cikarilinca oyun yeniden baslamis gibi skin efektine duser.
  await p.evaluate(() => { const g = window.__menu.game; if (g.me && g.me.alive) g.kill(g.me, 0); });
  await sleep(1400);
  const overOpen = await p.evaluate(() => !document.querySelector('#meta .mt-over').hidden);
  ok(overOpen, 'olum ekrani acildi (market girisi icin)');
  await p.locator('#meta .mt-over [data-act="shop"]').click();
  await sleep(500);
  await p.locator('#meta [data-do="tab:fx"]').click();
  await sleep(300);
  const offBtn = p.locator('#meta [data-do="off:fx"]');
  const varMi = await offBtn.count();
  if (varMi) await offBtn.first().click();
  await sleep(400);
  await p.keyboard.press('Escape');
  await sleep(200);
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    // Yeni tur baslat (retry butonu uzerinden).
    document.querySelector('#meta .mt-over [data-act="retry"]')?.click();
    for (let i = 0; i < 6; i++) window.advanceTime(120);
    return window.__diag();
  });
  ok(varMi === 1, 'TAKILI · Cikar butonu markette var');
  ok(!r.shopFx && !r.hasShopFx, 'UI cikarma sonrasi market efekti bagli degil');
  ok(r.skin === 22 && r.parts > 0, `yeni turda skin (Blue Dragon) efekti calisiyor (skin:${r.skin}, parts:${r.parts})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

/* ── 4) Düşük kalite: parçacık yok, damla sayısı/kütlesi aynı ────────── */
console.log('\n== 4. Dusuk kalite: partikul yok; damla sayisi/kutlesi korunur ==');
{
  const olc = async (quality) => {
    const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
    const errs = watch(p);
    await hazirla(p, { own: ['skin:bluedragon'], skin: 22, quality });
    const r = await p.evaluate(() => {
      const g = window.__menu.game;
      for (let i = 0; i < 8; i++) window.advanceTime(120);
      const parts = window.__diag().parts;
      // Damla sayisi/kutlesi: efekt kalitesinden bagimsiz olmali.
      g.food.cells.clear(); g.food.count = 0; g.food.regular = 99999;
      g.me.mass = 2000;
      g.kill(g.me, 0);
      let n = 0, sum = 0, gecerli = true, fxVar = false;
      for (const a of g.food.cells.values()) for (const q of a) {
        n++; sum += q.v;
        if (!(q.v > 0 && q.r > 0)) gecerli = false;
        if (q.fx) fxVar = true;
      }
      // Kare butcesi: render basinda yeniden hesaplanir (kaliteye gore).
      g.food.cells.clear(); g.food.count = 0;
      g.render(1 / 60);
      const bud = window.__diag().budget;
      return { parts, n, sum, gecerli, fxVar, bud };
    });
    await p.evaluate(() => {
      // Butce sprites sayaci temiz karede sifirlanmis olmali.
      const g = window.__menu.game;
      g.food.cells.clear(); g.food.count = 0;
      g.render(1 / 60);
    });
    // Ucus havuzu tur ICINDE mesru olarak dolar (nesne yeniden kullanimi).
    // Sifirlanma garantisi tur gecisindedir: replay sonrasi havuz bos olmali.
    const r2 = await p.evaluate(() => {
      const g = window.__menu.game;
      g.replay();
      return window.__diag();
    });
    ok(errs.length === 0, `${quality}: konsol hatasi yok`);
    await p.close();
    return { ...r, r2 };
  };

  const yuksek = await olc('high');
  const dusuk = await olc('low');
  ok(yuksek.parts > 0, `yuksek kalite: partikul var (${yuksek.parts})`);
  ok(dusuk.parts === 0, `dusuk kalite: partikul YOK (${dusuk.parts})`);
  ok(yuksek.n === dusuk.n && yuksek.n >= 3, `damla sayisi kaliteden bagimsiz (${yuksek.n}/${dusuk.n})`);
  const ort = (yuksek.sum + dusuk.sum) / 2;
  ok(Math.abs(yuksek.sum - dusuk.sum) / Math.max(1, ort) < 0.08,
    `toplam kutle korunur (high ${yuksek.sum.toFixed(0)} vs low ${dusuk.sum.toFixed(0)})`);
  ok(yuksek.gecerli && dusuk.gecerli && yuksek.fxVar && dusuk.fxVar, 'v/r gecerli, efekt etiketi her iki kalitede de var');
  ok(yuksek.bud.spark === 1200 && yuksek.bud.sprites === 0,
    `yuksek kalite kare butcesi baslangicta tam (spark:${yuksek.bud.spark} sprite:${yuksek.bud.sprites})`);
  ok(dusuk.bud.spark === 0 && dusuk.bud.sprites === 0,
    `dusuk kalite kare butcesi 0 (spark:${dusuk.bud.spark} sprite:${dusuk.bud.sprites})`);
  ok(yuksek.r2.flyingPool === 0 && dusuk.r2.flyingPool === 0, 'replay sonrasi ucus havuzu sifir');
}

/* ── 4b) Azaltilmis hareket (Efektler=Kapali): partikul yok ─────────── */
console.log('\n== 4b. Azaltilmis hareket: partikul yok, damla ayni ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:bluedragon'], skin: 22, fx: 'off' });
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    for (let i = 0; i < 8; i++) window.advanceTime(120);
    const d = window.__diag();
    g.food.cells.clear(); g.food.count = 0; g.food.regular = 99999;
    g.me.mass = 2000;
    g.kill(g.me, 0);
    let n = 0;
    for (const a of g.food.cells.values()) for (const q of a) n++;
    g.food.cells.clear(); g.food.count = 0;
    g.render(1 / 60);
    return { calm: d.calm, parts: d.parts, n, bursts: d.bursts, flying: d.flying };
  });
  ok(r.calm, 'sakin mod acik');
  ok(r.parts === 0, `sakin modda partikul YOK (${r.parts})`);
  ok(r.n >= 3, `olum damlalari yine dokulur (${r.n})`);
  ok(r.bursts === 0, `sakin modda toplama patlamasi YOK (${r.bursts})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

/* ── 5) Ardışık 12 replay: hata yok, sınırsız büyüme yok ─────────────── */
console.log('\n== 5. Ardisik 12 replay: hata yok, partikul sinirli ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:pinkdragon'], skin: 20 });
  const r = await p.evaluate(() => {
    const g = window.__menu.game;
    const tavan = window.__diag().maxParts;
    let maxParts = 0, maxShocks = 0, maxBursts = 0, maxFlying = 0, enBuyukPool = 0, hatali = '';
    for (let i = 0; i < 12; i++) {
      g.play('Efekt', 20);
      if (!(g.me && g.me.alive)) { hatali = `tur ${i}: me canli degil`; break; }
      const temiz = window.__diag();
      if (temiz.shocks || temiz.bursts || temiz.flying || temiz.flyingPool || temiz.parts) {
        hatali = `tur ${i}: temiz baslangic degil ${JSON.stringify(temiz)}`;
        break;
      }
      g.eatFood();
      for (let k = 0; k < 4; k++) window.advanceTime(120);
      maxParts = Math.max(maxParts, window.__diag().parts);
      g.kill(g.me, 0);
      window.advanceTime(700);
      const s = window.__diag();
      maxShocks = Math.max(maxShocks, s.shocks);
      maxBursts = Math.max(maxBursts, s.bursts);
      maxFlying = Math.max(maxFlying, s.flying);
      enBuyukPool = Math.max(enBuyukPool, s.flyingPool);
    }
    return { maxParts, maxShocks, maxBursts, maxFlying, enBuyukPool, tavan, hatali, sonAlive: !!(g.me && g.me.alive) };
  });
  ok(!r.hatali, `12 tur temiz basladi${r.hatali ? ' -> ' + r.hatali : ''}`);
  ok(r.maxParts <= r.tavan, `partikul tavani asilmadi (${r.maxParts} <= ${r.tavan})`);
  ok(r.maxShocks <= 8, `sok listesi sinirli (${r.maxShocks} <= 8)`);
  ok(r.maxBursts <= 160, `patlama listesi sinirli (${r.maxBursts} <= 160)`);
  ok(r.maxFlying <= 1200, `ucan yem sinirli (${r.maxFlying})`);
  ok(r.enBuyukPool <= 256, `ucus havuzu sinirli (${r.enBuyukPool} <= 256)`);
  ok(errs.length === 0, `konsol hatasi yok${errs.length ? ' -> ' + errs.join(' | ') : ''}`);
  await p.close();
}

/* ── 6) Kare butcesi: eski turdan devir almaz, sprite cizimi calisir ── */
console.log('\n== 6. Kare butcesi her karede tazelenir; sprite cizimi calisir ==');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = watch(p);
  await hazirla(p, { own: ['skin:bluedragon'], skin: 22 });
  const r = await p.evaluate(async () => {
    const { ensureDeathSprite } = await import('/src/systems/DeathSprites.ts');
    const g = window.__menu.game;
    // Once "butceyi tuket": buyuk olum, birkac kare ciz.
    g.me.mass = 2000;
    g.kill(g.me, 0);
    await ensureDeathSprite(8); // Blue Dragon dokusu hazir olsun (yoksa duz yem)
    window.advanceTime(200);
    const dolu = window.__diag().budget;
    // Yeni tur: butce tazelenmeli, eski sprite sayaci devretmemeli.
    g.play('Efekt', 22);
    g.food.cells.clear(); g.food.count = 0; g.food.regular = 99999;
    g.render(1 / 60);
    const temiz = window.__diag().budget;
    // Ayni turda tekrar ol: bu kare sprite cizebilmeli (tavan dolu degil).
    g.me.mass = 800;
    g.kill(g.me, 0);
    await ensureDeathSprite(8);
    g.render(1 / 60);
    const sonra = window.__diag().budget;
    return { dolu, temiz, sonra, cap: temiz.cap };
  });
  ok(r.dolu.sprites > 0, `olum karesinde sprite cizildi (${r.dolu.sprites})`);
  ok(r.temiz.sprites === 0 && r.temiz.spark === 1200,
    `yeni tur karesi tazelendi (spark:${r.temiz.spark} sprite:${r.temiz.sprites})`);
  ok(r.sonra.sprites > 0 && r.sonra.sprites <= r.cap,
    `yeni olum damlalari sprite olarak cizildi, tavana takilmadi (${r.sonra.sprites})`);
  ok(errs.length === 0, 'konsol hatasi yok');
  await p.close();
}

await b.close();
console.log(fail ? `\n${fail} HATA` : '\nTUM KONTROLLER GECTI ✓');
process.exit(fail ? 1 : 0);
