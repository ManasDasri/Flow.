// General Sans may be self-hosted but not redistributed, so it is downloaded at build time. Without it, Bricolage takes over.
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');

const out = resolve(__dirname, '../public/fonts/general-sans.woff2');

(async () => {
    if (existsSync(out)) return;
    try {
        const css = await (await fetch('https://api.fontshare.com/v2/css?f[]=general-sans@1&display=swap')).text();
        const url = css.match(/url\('([^']+\.woff2)'\)/)?.[1];
        if (!url) throw new Error('no woff2 in the Fontshare stylesheet');
        const res = await fetch(new URL(url, 'https://api.fontshare.com'));
        if (!res.ok) throw new Error(`font download returned ${res.status}`);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, Buffer.from(await res.arrayBuffer()));
        console.log('Downloaded General Sans from Fontshare.');
    } catch (error) {
        console.warn(`Could not download General Sans (${error.message}); headlines will fall back to Bricolage.`);
    }
})();
