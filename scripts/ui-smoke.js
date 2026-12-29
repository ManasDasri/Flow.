// Run through browser-ci.cjs, which bundles the real RTC module with fixture signalling.
// All account, room, and task requests use an in-browser fixture.
async (page) => {
    const origin = new URL(page.url()).origin;
    const failures = [];
    const engine = page.context().browser().browserType().name();
    // A check this engine can't make is listed in the results with why, never passed silently.
    const skipped = [];
    const skip = (check, reason) => skipped.push({ check, reason });
    page.on('pageerror', error => { if (!error.message.includes('Smoke test error')) failures.push(error.message); });
    const assert = (condition, message) => { if (!condition) throw new Error(message); };
    const visible = async selector => {
        await page.locator(selector).waitFor({ state: 'visible' });
        if (selector === '#join-modal') await page.waitForFunction(() => !document.getElementById('join-btn').disabled);
    };
    // Polls briefly: right after a resize, size transitions hold the old layout for a frame.
    // The sky picker: open it, then choose a sky from its grid.
    const pickSky = async (picker, sky) => {
        await picker.click();
        await picker.locator('xpath=following-sibling::*[@role="listbox"]').locator(`[data-value="${sky}"]`).click();
    };
    const fitsViewport = () => page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth, undefined, { timeout: 2000 }).catch(() => { throw new Error('Page overflows horizontally at ' + page.viewportSize().width + 'px'); });
    await page.emulateMedia({ reducedMotion: 'reduce' });

    await page.route('https://open.spotify.com/**', route => route.fulfill({ body: '<body>Spotify player fixture</body>', contentType: 'text/html' }));
    await page.route('https://www.youtube.com/**', route => route.fulfill({ body: '<body style="background:#14221b;color:#9baa9c;font:12px sans-serif;padding:20px">Background audio preview</body>', contentType: 'text/html' }));
    await page.addInitScript({ path: 'scripts/supabase-fixture.js' });
    // Camera fakes go on the prototype: WebKit can drop anything set on navigator.mediaDevices itself.
    await page.addInitScript(() => {
        if (window.MediaDevices) MediaDevices.prototype.getUserMedia = async () => { throw new Error('Camera disabled for UI test'); };
    });
    await page.goto(origin + '/login.html');
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.reload();

    // Landing page: fits every width, the hero timer responds, and old invite links still reach the room.
    await page.goto(origin + '/');
    for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await fitsViewport();
        await visible('#preview-toggle');
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert(await page.locator('.intro').isHidden(), 'Reduced motion must skip the opening animation');
    // An error on the page is reported to /api/errors, without the address's query string.
    // WebKit hides a beacon's body from Playwright, so the page keeps a copy of what it sent.
    await page.evaluate(() => { const send = navigator.sendBeacon.bind(navigator); navigator.sendBeacon = (url, body) => { window.__beacon = body; return send(url, body); }; });
    const reported = page.waitForRequest(request => request.url().endsWith('/api/errors') && request.method() === 'POST');
    await page.evaluate(() => setTimeout(() => { throw new Error('Smoke test error'); }));
    const report = JSON.parse((await reported).postData() ?? await page.evaluate(() => window.__beacon.text()));
    assert(report.message.includes('Smoke test error') && report.kind === 'error' && !report.page.includes('?'), 'Browser errors are reported to Flow\'s own endpoint');
    // Trusted Types: a raw HTML string is refused by the browser itself, so a missed escape cannot become script.
    // fixmyslop-ignore[sec/raw-html]: this assignment is the attack; the test passes only when the browser refuses it.
    assert(await page.evaluate(() => { try { document.createElement('div').innerHTML = '<img src=x onerror=alert(1)>'; return false; } catch { return true; } }), 'The page must refuse raw HTML strings (Trusted Types)');
    assert(await page.evaluate(() => { try { document.createElement('script').src = '/elsewhere.js'; return false; } catch { return true; } }), 'Script URLs must go through a policy too');
    // Installable: Chrome reads the manifest under the real Content-Security-Policy, the installed window opens the room, and each icon is the size it says.
    // Only Chromium can say how it parsed the manifest (over CDP); elsewhere the linked file is read and checked.
    let manifestUrl, manifest;
    if (engine === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        const { url, data, errors: manifestErrors } = await cdp.send('Page.getAppManifest');
        await cdp.detach();
        assert(data && !manifestErrors.length, 'Chrome should read the web app manifest: ' + (manifestErrors.map(error => error.message).join('; ') || 'none is linked'));
        manifestUrl = url;
        manifest = JSON.parse(data);
    } else {
        manifestUrl = await page.evaluate(() => document.querySelector('link[rel="manifest"]')?.href);
        assert(manifestUrl, 'The page should link a web app manifest');
        const response = await page.request.get(manifestUrl);
        assert(response.ok(), 'The web app manifest should load');
        manifest = await response.json();
        skip('manifest under the Content-Security-Policy', 'only Chromium reports how it parsed the manifest; the file itself is checked');
    }
    assert(manifest.name === 'Flow' && manifest.display === 'standalone' && new URL(manifest.start_url, manifestUrl).href === origin + '/room.html', 'The installed app should be Flow, in its own window, opening the room');
    const iconSizes = await page.evaluate(icons => Promise.all(icons.map(icon => new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(icon.sizes === image.naturalWidth + 'x' + image.naturalHeight);
        image.onerror = () => reject(new Error('App icon did not load: ' + icon.src));
        image.src = icon.src;
    }))), manifest.icons);
    assert(['192x192', '512x512'].every(size => manifest.icons.some(icon => icon.sizes === size)) && iconSizes.every(Boolean), 'The manifest needs 192 and 512 pixel icons that match their stated sizes');
    await page.screenshot({ path: 'output/playwright/landing-desktop.png' });
    await page.getByRole('button', { name: 'Play the demo', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('preview-time').textContent !== '25:00' && Number(getComputedStyle(document.body).getPropertyValue('--sun-y')) > .43);
    await page.getByRole('button', { name: 'Daylight', exact: true }).click();
    assert(await page.locator('html').getAttribute('data-theme') === 'daylight', 'Landing swatches should change the atmosphere');
    // Scroll-driven animations survive the CSS minifier (it once folded the timeline into the shorthand, which Chrome drops).
    assert(await page.evaluate(() => !CSS.supports('animation-timeline: scroll()') || (getComputedStyle(document.querySelector('.site-nav'), '::before').animationName === 'dock'
        && (matchMedia('(prefers-reduced-motion: reduce)').matches || getComputedStyle(document.querySelector('.dusk')).animationName === 'nightfall'))), 'The nav pill and the footer sunset keep their scroll animations in the built page');
    // The room tour: picking a part of the room spotlights it, in the picked sky, with the right panel open and its note beside it.
    await page.getByRole('button', { name: 'Chat and AI', exact: true }).click();
    assert(await page.evaluate(() => document.getElementById('room-shot').src.endsWith('/rooms/daylight-chat.webp') && document.querySelector('.spot').style.left === '75.5%'
        && document.getElementById('tour-name').textContent === 'Chat, with a study assistant'), 'The tour opens Chat in the current sky, spotlights it, and explains it');
    assert(await page.evaluate(async () => { const image = new Image(); image.src = '/rooms/daylight-chat.webp'; await image.decode(); return image.naturalWidth === 1600; }), 'Every tour still is served and decodes');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    assert(await page.evaluate(() => document.getElementById('tour-text').textContent.includes('six-character code')), 'The tour says how friends get in');
    // The browser's bars follow the sky: its top colour, at once, and again on the next visit.
    const themeColor = () => page.locator('meta[name="theme-color"]').getAttribute('content');
    assert(await themeColor() === 'rgb(127, 187, 230)', 'The theme colour should follow the chosen sky, not stay fixed');
    await page.reload();
    assert(await themeColor() === 'rgb(127, 187, 230)', 'A saved sky should set the theme colour when the page loads');
    await page.getByRole('button', { name: 'Forest', exact: true }).click();
    assert(await themeColor() === 'rgb(11, 42, 34)', 'The default sky should match the manifest\'s theme colour (#0b2a22)');
    assert(await page.getByRole('link', { name: 'Log in', exact: true }).first().getAttribute('href') === '/login.html', 'Signed-out visitors are sent to login');

    // Setup flow: every answer changes the page, is kept for the room, and ends in an account.
    await page.goto(origin + '/start.html');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    assert(await page.locator('#start-message').isVisible() && await page.locator('.step[data-step="name"]').isVisible(), 'Setup needs a name before moving on');
    await page.getByLabel('Your name').fill('Alex');
    assert(await page.locator('#start-greeting').innerText() === 'Hello, Alex.', 'The greeting should answer as the name is typed');
    await page.getByLabel('Your name').press('Enter');
    await page.getByRole('button', { name: 'Midnight', exact: true }).click();
    assert(await page.locator('html').getAttribute('data-theme') === 'midnight', 'Choosing a sky should retheme the page');
    await page.getByRole('button', { name: 'Forest', exact: true }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const sunAt = () => page.evaluate(() => Number(document.body.style.getPropertyValue('--sun-y')));
    const lowSun = await sunAt();
    await page.getByRole('button', { name: '45 min', exact: true }).click();
    assert(await page.locator('#start-minutes').innerText() === '45' && await sunAt() < lowSun, 'A longer block should lift the sun');
    await page.waitForFunction(() => !document.querySelector('.sun').getAnimations().length); // let it finish gliding to 45 first
    const sunBox = await page.locator('.sun').boundingBox();
    await page.mouse.move(sunBox.x + sunBox.width / 2, sunBox.y + sunBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(sunBox.x + sunBox.width / 2, sunBox.y - 60, { steps: 4 });
    await page.mouse.up();
    assert(Number(await page.locator('#start-minutes').innerText()) > 45, 'Dragging the sun up should lengthen the block');
    await page.getByLabel('Focus length in minutes').fill('30');
    for (const width of [1440, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: 'output/playwright/setup-desktop.png' });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await visible('.step[data-step="sky"]');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: /^Ocean/ }).click();
    await page.getByRole('button', { name: /^Silence/ }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: 'Create my account', exact: true }).click();
    assert((await page.locator('#start-message').innerText()).includes('email') && await page.evaluate(() => window.__fixture.calls.length) === 0, 'Setup must validate before reaching auth');
    // With "Confirm email" on: a typo is caught, the address is verified by a link, and only then is there an account.
    await page.evaluate(() => { window.__fixture.requireConfirm = true; });
    await page.getByLabel('Email address').fill('alex@gmial.com');
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.getByRole('button', { name: 'Create my account', exact: true }).click();
    assert((await page.locator('#start-message').innerText()).includes('Did you mean alex@gmail.com?') && !await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'signup')), 'A likely typo is questioned before anything is sent');
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.evaluate(() => addEventListener('pagehide', () => sessionStorage.setItem('test-signup', JSON.stringify(window.__fixture.calls.find(call => call.action === 'signup')))));
    await page.getByRole('button', { name: 'Create my account', exact: true }).click();
    await page.waitForURL(origin + '/verify.html');
    assert(await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-signup') || '{}').redirectTo) === origin + '/verify.html', 'The email links back to Flow\'s own page');
    assert(await page.getByRole('heading', { name: 'Check your inbox.' }).isVisible() && await page.locator('#verify-email').innerText() === 'alex@example.com', 'Signing up says where the link went');
    await page.getByRole('button', { name: 'Send it again', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.startsWith('Sent.') && document.getElementById('verify-resend').disabled);
    assert(await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'resend' && call.email === 'alex@example.com')), 'The link can be sent again, then waits a minute');
    // A wrong address: back to the email step only, with the earlier answers kept and the old address ready to fix.
    await page.getByRole('link', { name: 'use a different email', exact: true }).click();
    await page.getByLabel('Email address').waitFor();
    assert(await page.getByLabel('Email address').inputValue() === 'alex@example.com' && await page.getByRole('button', { name: 'Create my account', exact: true }).isVisible()
        && await page.locator('#start-name').inputValue() !== '', 'Using a different email goes straight to the email step, not the whole setup');
    await page.goto(origin + '/verify.html');
    // Opening a link only asks: scanners can't spend the token, and nothing happens without a tap.
    await page.goto(origin + '/verify.html?token_hash=used-token&type=email');
    await page.getByRole('heading', { name: 'Confirm your email.' }).waitFor();
    assert(new URL(page.url()).search === '' && !await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'verify')), 'Opening the link takes the token out of the address and confirms nothing yet');
    await page.getByRole('button', { name: 'Confirm my email', exact: true }).click();
    await page.getByRole('heading', { name: 'This link has expired.' }).waitFor();
    // A link from someone else's sign-up names their account, and gets none of this browser's setup.
    await page.evaluate(() => localStorage.setItem('flow_verify_email', 'someone-else@example.com'));
    await page.goto(origin + '/verify.html?token_hash=good-token&type=email');
    // A dropped connection leaves the link usable: back to the same button, saying why.
    await page.evaluate(() => { window.__fixture.authFailure = true; });
    await page.getByRole('button', { name: 'Confirm my email', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('couldn’t be reached'));
    assert(await page.getByRole('heading', { name: 'Confirm your email.' }).isVisible(), 'After a connection failure the sign-up link can be tapped again');
    await page.evaluate(() => { window.__fixture.authFailure = false; });
    await page.getByRole('button', { name: 'Confirm my email', exact: true }).click();
    await page.getByRole('heading', { name: 'You’re verified.' }).waitFor();
    assert(await page.locator('#verify-account').innerText() === 'alex@example.com' && await page.evaluate(() => localStorage.getItem('flow_named') === null && localStorage.getItem('flow_pending_name') !== null), 'The account is named, and the setup name is kept back when the address isn\'t the one set up here');
    // This browser's own link: confirmed, signed in, and the name from setup is saved.
    await page.evaluate(() => { localStorage.setItem('flow_verify_email', 'alex@example.com'); localStorage.removeItem('fixture-session'); });
    await page.goto(origin + '/verify.html?token_hash=good-token&type=email');
    await page.getByRole('button', { name: 'Confirm my email', exact: true }).click();
    await page.getByRole('heading', { name: 'You’re verified.' }).waitFor();
    assert(await page.evaluate(() => localStorage.getItem('flow_named') === '1' && localStorage.getItem('flow_signed_in') !== null), 'Confirming your own link signs in and keeps the name from setup');
    await page.getByRole('link', { name: 'Open my space', exact: true }).click();
    await page.waitForURL(origin + '/room.html');
    await visible('#join-modal');
    assert(await page.locator('#lobby-step').isVisible(), 'A name given during setup must not be asked for again');
    assert(await page.evaluate(() => localStorage.getItem('flow_focus_minutes')) === '30', 'Setup choices should be kept for the room');
    // A room created after setup starts with the chosen focus length and shows the first-session checklist.
    await page.getByRole('button', { name: 'Create a room', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('time-display').textContent === '30:00');
    await visible('#room-guidance');
    await page.getByRole('button', { name: 'Start timer', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-check="timer"]').classList.contains('done'));
    // Skip puts the checklist away for good.
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    assert(await page.locator('#room-guidance').isHidden() && await page.evaluate(() => localStorage.getItem('flow_first_session')) === 'done', 'Skip hides the first-session checklist and remembers it');
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await page.getByRole('button', { name: 'Step away', exact: true }).click();
    await visible('#join-modal');
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });

    // Forgot password: the same email-link page, with type=recovery.
    const resetStatus = () => page.locator('#verify-status').innerText();
    const resetCalls = () => page.evaluate(() => window.__fixture.calls.filter(call => call.action === 'reset'));
    await page.goto(origin + '/login.html');
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.getByRole('link', { name: 'Forgot password?', exact: true }).click();
    await page.waitForURL(origin + '/verify.html?forgot');
    await page.getByRole('heading', { name: 'Reset your password.' }).waitFor();
    assert(await page.locator('#forgot-email').inputValue() === 'alex@example.com', 'The reset page starts with the address typed on login');
    await page.screenshot({ path: 'output/playwright/reset-request.png' });
    await page.locator('#forgot-email').fill('alex@gmial.com');
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
    assert((await resetStatus()).includes('Did you mean alex@gmail.com?') && (await resetCalls()).length === 0, 'A likely typo is questioned before a reset is sent');
    await page.locator('#forgot-email').fill('alex@example.com');
    await page.evaluate(() => { window.__fixture.resetError = 'For security purposes, you can only request this after 42 seconds.'; });
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('a moment ago'));
    assert(await page.getByRole('heading', { name: 'Reset your password.' }).isVisible() && await page.getByRole('button', { name: 'Send reset link', exact: true }).isEnabled(), 'A rate-limited request says to wait and can be tried again');
    await page.evaluate(() => { window.__fixture.resetError = null; window.__fixture.authFailure = true; });
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('could not be sent'));
    await page.evaluate(() => { window.__fixture.authFailure = false; });
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
    await page.getByRole('heading', { name: 'Check your inbox.' }).waitFor();
    const sentReset = (await resetCalls()).at(-1);
    assert(await page.locator('#reset-to').innerText() === 'alex@example.com' && sentReset.email === 'alex@example.com' && sentReset.redirectTo === origin + '/verify.html', 'The reset says where the link went, and the link comes back to Flow');
    assert(await page.locator('#reset-again').isDisabled() && (await resetStatus()).startsWith('Sent.'), 'Sending again waits a minute');
    const resetTokens = await page.evaluate(() => window.__fixture.tokens);
    assert(resetTokens.length === 2 && resetTokens.every(token => token?.startsWith('captcha-')) && resetTokens[0] !== resetTokens[1], 'Each reset request sends a fresh captcha token');
    await page.screenshot({ path: 'output/playwright/reset-sent.png' });
    await page.getByRole('button', { name: 'use another email', exact: true }).click();
    await page.getByRole('heading', { name: 'Reset your password.' }).waitFor();
    // The link only asks first, like the sign-up link; a used one offers a fresh one.
    await page.goto(origin + '/verify.html?token_hash=used-token&type=recovery');
    await page.getByRole('heading', { name: 'Reset your password.' }).waitFor();
    assert(new URL(page.url()).search === '' && !await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'verify')), 'Opening the reset link takes the token out of the address and uses nothing yet');
    await page.screenshot({ path: 'output/playwright/reset-link.png' });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('expired'));
    assert(await page.getByRole('button', { name: 'Send reset link', exact: true }).isVisible(), 'An expired reset link offers to send a new one');
    await page.screenshot({ path: 'output/playwright/reset-expired.png' });
    await page.goto(origin + '/verify.html?token_hash=good-token&type=recovery');
    // A dropped connection isn't an expired link: it says so, and the same tap works again.
    await page.evaluate(() => { window.__fixture.authFailure = true; });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('couldn’t be reached'));
    assert(await page.getByRole('button', { name: 'Continue', exact: true }).isEnabled(), 'After a connection failure the reset link can be tapped again');
    await page.evaluate(() => { window.__fixture.authFailure = false; });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('heading', { name: 'Choose a new password.' }).waitFor();
    assert(await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'verify' && call.type === 'recovery')) && await page.locator('#pw-account').innerText() === 'alex@example.com', 'A good reset link names the account');
    await page.getByLabel('New password').fill('short');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    assert((await resetStatus()).includes('8 characters') && !await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'update-user')), 'A short password is caught before saving');
    await page.evaluate(() => { window.__fixture.updateError = 'New password should be different from the old password.'; });
    await page.getByLabel('New password').fill('test-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('verify-status').textContent.includes('current password'));
    await page.screenshot({ path: 'output/playwright/reset-same.png' });
    await page.evaluate(() => { window.__fixture.updateError = null; });
    await page.getByRole('button', { name: 'Show password', exact: true }).click();
    assert(await page.getByLabel('New password').getAttribute('type') === 'text', 'The new password can be shown');
    await page.getByLabel('New password').fill('a-new-password');
    for (const width of [390, 320]) { await page.setViewportSize({ width, height: 800 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await page.getByRole('heading', { name: 'Password changed.' }).waitFor();
    assert(await page.evaluate(() => window.__fixture.calls.some(call => call.action === 'update-user' && call.password === 'a-new-password') && localStorage.getItem('flow_signed_in') !== null) && await resetStatus() === '', 'The new password is saved and the person is signed in');
    assert(await page.getByRole('link', { name: 'Open my space', exact: true }).getAttribute('href') === '/room.html', 'After a reset, the space is one tap away');
    await page.screenshot({ path: 'output/playwright/reset-done.png' });
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });

    await page.goto(origin + '/?room=FOCUS6');
    await page.waitForURL(origin + '/login.html?room=FOCUS6');
    assert((await page.locator('#invite-note').innerText()).includes('FOCUS6'), 'An invite code should survive the trip through login');
    await page.goto(origin + '/login.html');
    for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await fitsViewport();
        await visible('#login-btn');
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: 'output/playwright/after-login-desktop.png' });
    await page.getByRole('button', { name: 'Show password', exact: true }).click();
    assert(await page.locator('#password-input').getAttribute('type') === 'text', 'Password visibility should toggle');
    await page.getByRole('button', { name: 'Hide password', exact: true }).click();
    await pickSky(page.getByRole('button', { name: 'Your atmosphere' }), 'midnight');
    await page.reload();
    assert(await page.locator('html').getAttribute('data-theme') === 'midnight', 'Theme should persist');
    await pickSky(page.getByRole('button', { name: 'Your atmosphere' }), 'forest');
    await page.getByLabel('Email address').fill('invalid');
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    assert(await page.evaluate(() => window.__fixture.calls.length) === 0, 'Invalid email must not reach auth');
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.evaluate(() => { window.__fixture.authFailure = true; });
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('#error-message').waitFor({ state: 'visible' });
    assert(!(await page.locator('#login-btn').isDisabled()), 'Login must recover after network failure');
    // The captcha (on in the fixture, as in Supabase): every request carries a token of its own,
    // and a refused or missing check says so and can be tried again.
    await page.evaluate(() => { window.__fixture.authFailure = false; window.__fixture.captchaReject = true; });
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('error-message').textContent.includes('security check'));
    assert(await page.locator('#login-btn').isEnabled(), 'A refused captcha can be tried again');
    const loginTokens = await page.evaluate(() => window.__fixture.tokens);
    assert(loginTokens.length === 2 && loginTokens.every(token => token?.startsWith('captcha-')) && loginTokens[0] !== loginTokens[1], 'Each log-in attempt sends a fresh captcha token');
    await page.screenshot({ path: 'output/playwright/captcha-refused.png' });
    await page.evaluate(() => sessionStorage.setItem('captcha-fail', '1'));
    await page.reload();
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('error-message').textContent.includes('security check'));
    assert(await page.evaluate(() => window.__fixture.tokens.length === 1 && window.__fixture.tokens[0] === undefined), 'A captcha that could not run sends no token, and says so');
    await page.evaluate(() => sessionStorage.removeItem('captcha-fail'));
    await page.reload();
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.evaluate(() => { window.__fixture.authFailure = false; window.__fixture.delay = 150; });
    await page.getByLabel('Password', { exact: true }).press('Enter');
    await page.waitForURL(origin + '/room.html');
    await visible('#join-modal');
    await page.screenshot({ path: 'output/playwright/after-lobby-desktop.png' });
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await visible('#lobby-error');
    assert(await page.evaluate(() => window.__fixture.calls.filter(call => call.action === 'rpc' && call.name.startsWith('join')).length) === 0, 'Invalid room code must not call the backend');
    await page.getByLabel('Room code', { exact: true }).fill('FOCUS6');
    await page.evaluate(() => { window.__fixture.rpcError = 'Incorrect PIN'; });
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('join-btn').disabled);
    assert((await page.locator('#lobby-error').innerText()).includes('PIN'), 'Wrong PIN should show an inline error');
    await page.evaluate(() => { window.__fixture.rpcError = 'throw'; });
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('join-btn').disabled);
    assert(await page.locator('#app').isHidden(), 'Failed join must stay in the lobby');
    await page.evaluate(() => { window.__fixture.rpcError = null; });

    // Ready to join: the camera preview comes first, and nothing reaches the room until you join.
    await page.evaluate(() => localStorage.setItem('flow_preview', '1'));
    const channelsBefore = await page.evaluate(() => window.__fixture.channelCount);
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await page.getByRole('heading', { name: 'Ready to join?' }).waitFor();
    await page.waitForFunction(() => !document.getElementById('preview-join').disabled);
    assert(await page.locator('#preview-room').innerText() === 'FOCUS6' && await page.evaluate(() => window.__fixture.channelCount) === channelsBefore, 'The preview names the room, and nobody there can see you yet');
    // This test browser has no camera: the preview says so, and the switch can't be pressed.
    assert(await page.locator('#preview-cam').isDisabled() && await page.locator('#preview-off-text').innerText() === 'No camera available', 'Without a camera the preview says so plainly');
    await page.screenshot({ path: 'output/playwright/camera-preview.png' });
    for (const width of [390, 320]) { await page.setViewportSize({ width, height: 800 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await visible('#join-modal');
    assert(await page.locator('#app').isHidden() && await page.evaluate(() => window.__fixture.channelCount) === channelsBefore, 'Back returns Home without entering the room');
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await page.getByRole('button', { name: 'Join now', exact: true }).click();
    await page.evaluate(() => localStorage.setItem('flow_preview', '0'));
    await page.locator('#new-task-input').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.getElementById('new-task-input').disabled);
    // Arriving partway through a block: the sun takes the room's place, and a note says so.
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 600, isRunning: true } }));
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('15 min into a focus block'));
    // Stepping away during the block: the room's clock carries on, your tile quiets down.
    await page.getByRole('button', { name: 'Be right back', exact: true }).hover();
    await page.waitForFunction(() => { const button = document.getElementById('toggle-away'); return button.dataset.tip.includes('pauses your focus time') && getComputedStyle(button, '::after').opacity === '1'; });
    await page.getByRole('button', { name: 'Be right back', exact: true }).click();
    assert(await page.locator('#video-wrapper-local').evaluate(tile => tile.classList.contains('is-away')) && await page.locator('#toggle-away').getAttribute('aria-pressed') === 'true', 'Stepping away should dim your tile');
    assert(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed') === 'true', 'Stepping away must not touch the room\'s timer');
    await page.waitForFunction(() => document.body.textContent.includes('Stepped away'));
    await page.getByRole('button', { name: 'I’m back', exact: true }).click();
    await page.waitForFunction(() => /Welcome back\. \d+ min left in this block\./.test(document.getElementById('toast').textContent));
    assert(!await page.locator('#video-wrapper-local').evaluate(tile => tile.classList.contains('is-away')), 'Coming back should restore your tile');
    // Between blocks the same button means "start without me".
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'shortBreak', duration: 300, timeLeft: 300, isRunning: false } }));
    await page.getByRole('button', { name: 'Back next block', exact: true }).click();
    await page.waitForFunction(() => document.body.textContent.includes('Back for the next block'));
    await page.getByRole('button', { name: 'I’m back', exact: true }).click();
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: false } }));
    // The digits can be hidden; the sun still shows the block, and the choice is remembered.
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 900, isRunning: true } }));
    await page.getByRole('button', { name: 'Hide time', exact: true }).click();
    await page.waitForFunction(() => getComputedStyle(document.getElementById('time-display')).visibility === 'hidden');
    assert(await page.title() === 'Focusing | Flow' && await page.evaluate(() => localStorage.getItem('flow_hide_time')) === '1', 'Hiding the time should hide the digits, also from the tab title');
    await page.getByRole('button', { name: 'Show time', exact: true }).click();
    await page.waitForFunction(() => getComputedStyle(document.getElementById('time-display')).visibility === 'visible');
    assert(/^\d\d:\d\d \| Flow$/.test(await page.title()), 'Showing the time brings the digits back');
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: false } }));
    // Someone else stepping away is shown on their tile only: no sound, no note.
    await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-away', newPresences: [{ username: 'Noor', isDummyMedia: true, status: 'Stepped away' }] }));
    await page.waitForFunction(() => document.getElementById('video-wrapper-zz-away')?.classList.contains('is-away'));
    await page.evaluate(() => window.__fixture.handlers['broadcast:bye']({ payload: { userId: 'zz-away' } }));
    await page.waitForFunction(() => !document.getElementById('video-wrapper-zz-away'), undefined, { timeout: 10000 });
    // Two people: changing a status is not leaving, and an older timer state never stops a newer one.
    await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-mia', newPresences: [{ username: 'Mia', isDummyMedia: true }] }));
    await page.waitForFunction(() => document.getElementById('video-wrapper-zz-mia'));
    // Only the host runs the timer (sql/018). Here we're a guest: the controls are dimmed, and the note says who runs it.
    assert(await page.locator('#timer-toggle-btn').isDisabled() && (await page.locator('#timer-runner').innerText()).includes('runs the timer'), 'A guest sees who runs the timer, and can\'t change it');
    const sentBefore = await page.evaluate(() => window.__fixture.calls.filter(call => call.value?.event === 'timer-updated').length);
    await page.keyboard.press('s');
    assert(await page.evaluate(() => window.__fixture.calls.filter(call => call.value?.event === 'timer-updated').length) === sentBefore, 'The S shortcut doesn\'t change the timer for a guest either');
    // The host starts it.
    const started = { version: 5, by: 'zz-mia' };
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: true, version: 5, from: 'zz-mia' } }));
    await page.waitForFunction(() => document.getElementById('timer-toggle-btn').getAttribute('aria-pressed') === 'true');
    // Mia's status changes, so Supabase re-tracks her: a "join" for someone already here, then her old copy "leaves".
    await page.evaluate(() => {
        const handlers = window.__fixture.handlers, before = [{ username: 'Mia', isDummyMedia: true }], after = [{ username: 'Mia', isDummyMedia: true, status: 'Deep Focus' }];
        handlers['presence:join']({ key: 'zz-mia', currentPresences: before, newPresences: after });
        handlers['presence:leave']({ key: 'zz-mia', currentPresences: after, leftPresences: before });
    });
    // One more second counted off: the timer is running, and has handled whatever was just sent.
    const nextTick = async () => {
        const now = await page.locator('#time-display').textContent();
        await page.waitForFunction(text => document.getElementById('time-display').textContent !== text, now);
    };
    // Her page answers with the state it had a moment ago: paused, one version behind.
    await page.evaluate(version => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: false, version: version - 1, from: 'zz-mia' } }), started.version);
    await nextTick();
    assert(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed') === 'true', 'An older timer state must not stop the running timer');
    assert(!await page.evaluate(() => document.body.textContent.includes('Mia left the room')) && await page.locator('#video-wrapper-zz-mia').count() === 1, 'A status change is not someone leaving');
    // A time-only correction from the same version: a one-second difference is ignored, a real drift is corrected.
    const shown = () => page.locator('#time-display').innerText();
    const before = await shown();
    await page.evaluate(({ version, by }) => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', timeLeft: 1499, version, from: by } }), started);
    assert(Math.abs(Date.parse('1970-01-01T00:' + (await shown())) - Date.parse('1970-01-01T00:' + before)) <= 2000, 'A one-second difference does not make the clock jump');
    await page.evaluate(({ version, by }) => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', timeLeft: 1200, version, from: by } }), started);
    await page.waitForFunction(() => document.getElementById('time-display').textContent.trim().startsWith('20:'));
    // A huge jump in version is refused (it would lock the timer against every later change),
    // and a forged author is ignored: `by` comes from the database-stamped sender.
    await page.evaluate(version => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: false, version: version + 1000000, from: 'zz-mia' } }), started.version);
    await page.evaluate(({ version, by }) => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', timeLeft: 600, version, by, from: 'zz-someone-else' } }), started);
    await nextTick();
    assert(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed') === 'true' && /^(19|20):/.test(await page.locator('#time-display').innerText()), 'A huge version jump or a forged author changes nothing');
    // A newer change from Mia does stop it.
    await page.evaluate(version => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1500, timeLeft: 1200, isRunning: false, version: version + 1, from: 'zz-mia' } }), started.version);
    await page.waitForFunction(() => document.getElementById('timer-toggle-btn').getAttribute('aria-pressed') === 'false');
    await page.evaluate(() => window.__fixture.handlers['broadcast:bye']({ payload: { userId: 'zz-mia' } }));
    await page.waitForFunction(() => !document.getElementById('video-wrapper-zz-mia'), undefined, { timeout: 10000 });
    assert(await page.locator('#toggle-cam').getAttribute('aria-pressed') === 'false', 'Unavailable camera should display its off state');
    await page.locator('.reactions-menu summary').click();
    for (const name of ['Thumbs up', 'Heart', 'Laugh', 'Celebrate']) await page.getByRole('button', { name, exact: true }).click();
    // Reactions are drawn icons, gone after a few seconds. With reduced motion they aren't thrown: each is placed at the bottom of the tile at once.
    assert(await page.locator('#video-wrapper-local .floating-reaction svg').count() === 4, 'Each reaction shows its icon, not an emoji');
    assert(await page.locator('#video-wrapper-local').evaluate(tile => [...tile.querySelectorAll('.floating-reaction')].every(el => { const box = el.getBoundingClientRect(), frame = tile.getBoundingClientRect(); return box.left >= frame.left - 1 && box.right <= frame.right + 1 && box.bottom <= frame.bottom + 1; })), 'Reactions stay inside the tile');
    await page.waitForFunction(() => !document.querySelector('#video-wrapper-local .floating-reaction'), undefined, { timeout: 6500 });
    await page.getByRole('button', { name: 'Raise hand', exact: true }).click();
    await visible('.hand-raised-badge');
    await page.getByRole('button', { name: 'Raise hand', exact: true }).click();
    assert(await page.locator('.reactions-menu').evaluate(menu => menu.open), 'Picking reactions keeps the tray open');
    await page.locator('.stage-header h1').click();
    assert(!await page.locator('.reactions-menu').evaluate(menu => menu.open), 'Clicking anywhere else closes the reaction tray');
    await page.locator('.reactions-menu summary').click();
    await page.keyboard.press('Escape');
    assert(!await page.locator('.reactions-menu').evaluate(menu => menu.open), 'Escape closes the reaction tray');
    await page.getByRole('button', { name: 'Toggle microphone', exact: true }).click();
    assert(await page.locator('#toggle-mic').getAttribute('aria-pressed') === 'false', 'Mic should toggle off');
    assert(await page.evaluate(() => window.__fixture.tracked.micOff === true), 'Muting tells the room, so your tile shows it');
    await page.getByRole('button', { name: 'Toggle microphone', exact: true }).click();
    assert(await page.evaluate(() => window.__fixture.tracked.micOff === false), 'Unmuting tells the room too');
    await page.getByRole('button', { name: 'Toggle camera', exact: true }).click();
    await page.getByLabel('New shared task').fill('Review chapter 4');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.task-checkbox') && !document.querySelector('.task-checkbox').disabled);
    await page.getByRole('button', { name: 'Complete task: Review chapter 4', exact: true }).focus();
    await page.keyboard.press('Space');
    assert(await page.locator('#room-task-progress-text').innerText() === '100%', 'Keyboard task completion should update progress');
    await page.getByRole('button', { name: 'Mark incomplete: Review chapter 4', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('room-task-progress-fill').getBoundingClientRect().width < 1);
    await page.locator('.stage-header h1').click();
    await page.screenshot({ path: 'output/playwright/after-room-desktop.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'output/playwright/after-room-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await page.screenshot({ path: 'output/playwright/after-leave-desktop.png' });
    await page.getByRole('button', { name: 'Stay in room', exact: true }).click();
    // The assignee menu is never narrower than its own options, so "Unassigned" is not cut off.
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
        assert(await page.locator('.task-assignee-select').first().evaluate(select => {
            const shown = select.getBoundingClientRect().width;
            select.style.maxWidth = 'none';
            const natural = select.getBoundingClientRect().width;
            select.style.maxWidth = '';
            return select.selectedOptions[0].text === 'Unassigned' && shown >= natural - .5;
        }), 'The assignee menu should show "Unassigned" in full at ' + width + 'px');
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.task-assignee-select').selectOption('test-user');
    await page.waitForFunction(() => document.querySelector('.task-item')?.getAttribute('aria-busy') === 'false');
    assert(await page.evaluate(() => window.__fixture.tables.tasks[0].assigned_to) === 'test-user', 'Task assignment should persist');

    // From here this person hosts FOCUS6 (as after a hand-over), so the timer is theirs to run.
    await page.evaluate(() => {
        const fixture = window.__fixture;
        fixture.tables.rooms.push({ id: 'focus6-room', room_code: 'FOCUS6', created_by: fixture.tables.profiles[0].id, host_away: false, acting_host: null });
        fixture.handlers['broadcast:host-changed']({ payload: { host: fixture.tables.profiles[0].id, name: 'Alex' } });
    });
    await page.waitForFunction(() => !document.getElementById('timer-toggle-btn').disabled && document.getElementById('timer-runner').textContent === '');
    await page.getByRole('button', { name: 'Start timer', exact: true }).click();
    await visible('[aria-label="Pause timer"]');
    await page.getByRole('button', { name: 'Pause timer', exact: true }).click();
    await page.getByRole('button', { name: 'Break', exact: true }).click();
    assert(await page.locator('#time-display').innerText() === '05:00', 'Break should show five minutes');
    await page.getByRole('button', { name: 'Long break', exact: true }).click();
    assert(await page.locator('#time-display').innerText() === '15:00', 'Long break should show fifteen minutes');
    await page.getByRole('button', { name: 'Reset timer', exact: true }).click();
    await page.getByRole('button', { name: 'Focus', exact: true }).click();
    await page.getByRole('button', { name: 'Toggle Focus Mode', exact: true }).click();
    await visible('#timer-toggle-btn');
    await visible('#focus-mode-toggle');
    await page.getByRole('button', { name: 'Toggle Focus Mode', exact: true }).click();
    await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
    await page.getByLabel('Focus (minutes)', { exact: true }).fill('30');
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
    assert(await page.locator('#time-display').innerText() === '30:00', 'Timer settings should apply');
    // Someone else changes the lengths: opening the dialog shows theirs, not the page's old ones.
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 3000, timeLeft: 3000, isRunning: false, durations: { focus: 3000, shortBreak: 600, longBreak: 1200 } } }));
    await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
    const lengths = await Promise.all(['Focus (minutes)', 'Short break (minutes)', 'Long break (minutes)'].map(label => page.getByLabel(label, { exact: true }).inputValue()));
    assert(lengths.join() === '50,10,20', `The dialog should show the room's current lengths, got ${lengths}`);
    await page.locator('#close-timer-settings-btn').click();
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 1800, timeLeft: 1800, isRunning: false, durations: { focus: 1800, shortBreak: 300, longBreak: 900 } } }));
    // Shortcuts act on the room but never while a control has focus or a dialog is open.
    await page.locator('.stage-header h1').click();
    await page.keyboard.press('s');
    await visible('[aria-label="Pause timer"]');
    await page.keyboard.press('s');
    await visible('[aria-label="Start timer"]');
    await page.keyboard.press('?');
    await visible('#shortcuts-modal');
    await page.keyboard.press('s');
    assert(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed') === 'false', 'Shortcuts must pause while a dialog is open');
    await page.keyboard.press('Escape');
    await page.getByLabel('New shared task').fill('s');
    assert(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed') === 'false', 'Typing must not trigger shortcuts');
    await page.getByLabel('New shared task').fill('');
    // C opens chat ready to type and N opens notifications; both leave focus mode, and typing a message never triggers them.
    const focusedId = () => page.evaluate(() => document.activeElement?.id);
    const notificationsOpen = () => page.locator('#notify').evaluate(panel => panel.open);
    await page.locator('.stage-header h1').click();
    await page.keyboard.press('c');
    assert(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected') === 'true' && await focusedId() === 'chat-input' && await page.locator('#chat-input').inputValue() === '', 'C should open the Chat tab with the message box focused');
    await page.keyboard.press('n');
    assert(await page.locator('#chat-input').inputValue() === 'n' && !await notificationsOpen(), 'Typing a message must not trigger shortcuts');
    await page.locator('#chat-input').fill('');
    await page.locator('.stage-header h1').click();
    await page.keyboard.press('n');
    assert(await notificationsOpen() && await focusedId() === 'notify-summary', 'N should open notifications');
    await page.locator('.stage-header h1').click();
    assert(!await notificationsOpen(), 'Clicking elsewhere should close notifications');
    await page.keyboard.press('f');
    await page.keyboard.press('n');
    assert(!await page.evaluate(() => document.body.classList.contains('focus-active')) && await notificationsOpen(), 'N should leave focus mode to show notifications');
    await page.locator('.stage-header h1').click();
    await page.keyboard.press('f');
    await page.keyboard.press('c');
    assert(!await page.evaluate(() => document.body.classList.contains('focus-active')) && await focusedId() === 'chat-input', 'C should leave focus mode to show chat');
    await page.locator('#chat-input').blur();

    // Soundscape buttons are exclusive toggles and generate audio locally.
    await page.getByRole('tab', { name: 'Sound', exact: true }).click();
    for (const name of ['Rain', 'Ocean', 'Fireplace', 'Wind', 'Night', 'Deep hum']) await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: 'Rain', exact: true }).click();
    await page.getByRole('button', { name: 'Ocean', exact: true }).click();
    assert(await page.getByRole('button', { name: 'Rain', exact: true }).getAttribute('aria-pressed') === 'false' && await page.getByRole('button', { name: 'Ocean', exact: true }).getAttribute('aria-pressed') === 'true', 'Only one soundscape plays at a time');
    await page.getByRole('button', { name: 'Ocean', exact: true }).click();
    assert(await page.getByRole('button', { name: 'Ocean', exact: true }).getAttribute('aria-pressed') === 'false', 'Clicking the active soundscape stops it');
    assert(await page.locator('#sound-volume').inputValue() === '40', 'The soundscape volume starts at its default');
    await page.locator('#sound-volume').fill('65');
    assert(await page.evaluate(() => localStorage.getItem('flow_sound_volume')) === '65', 'A new soundscape volume should be saved');
    await page.getByRole('tab', { name: 'Tasks', exact: true }).click();

    // A message's name comes from who the database says sent it, not from what the message claims.
    await page.evaluate(() => {
        const fixture = window.__fixture;
        fixture.handlers['presence:join']({ key: 'zz-sam', newPresences: [{ username: 'Sam', isDummyMedia: true }] });
        fixture.handlers['broadcast:chat-message']({ payload: { sender: 'Riya', text: 'Pretending to be Riya', from: 'zz-sam' } });
        fixture.handlers['broadcast:chat-message']({ payload: { sender: 'AI Assistant', text: 'Pretending to be the assistant', question: 'SN1 vs SN2?', from: 'zz-sam' } });
        fixture.handlers['broadcast:bye']({ payload: { userId: 'zz-sam' } });
    });
    assert(JSON.stringify(await page.locator('#chat-messages .message-sender').allInnerTexts()) === JSON.stringify(['Sam', 'AI Assistant, asked by Sam']), 'Chat must show the verified sender');
    assert(await page.locator('#chat-messages .ai-question').innerText() === 'Sam asked SN1 vs SN2?', 'An answer shows the question it answers, and who asked it');
    assert(await page.evaluate(() => [...document.querySelectorAll('#chat-messages .message-time')].every(time => Math.abs(Date.parse(time.dateTime) - Date.now()) < 60000
        && time.textContent === new Date(time.dateTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) && document.querySelectorAll('#chat-messages .message-time').length === 2), 'Every message shows the time it arrived');
    await page.waitForFunction(() => !document.getElementById('video-wrapper-zz-sam'), undefined, { timeout: 10000 }); // the goodbye clears their tile
    await page.evaluate(() => { document.getElementById('chat-messages').replaceChildren(); document.getElementById('chat-unread').textContent = '0'; document.getElementById('chat-unread').classList.add('hidden'); document.getElementById('notify-clear').click(); });

    // A chat message that would go unseen raises a badge on the tab and a line in the notification centre.
    await page.evaluate(() => window.__fixture.handlers['broadcast:chat-message']({ payload: { sender: 'Riya', text: '<b>Ready</b> when you are' } }));
    assert(await page.locator('#chat-unread').innerText() === '1' && await page.locator('#notify-count').innerText() === '1', 'An unseen message should be counted in both places');
    await page.locator('#notify-summary').click();
    assert((await page.locator('#notify-list').innerText()).includes('Riya: <b>Ready</b> when you are') && await page.locator('#notify-list b').count() === 0, 'Notifications must show message text as text');
    await page.locator('#notify-count').waitFor({ state: 'hidden' }); // opening the list marks it read
    await page.locator('#notify-list button').first().click();
    assert(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected') === 'true' && await page.locator('#chat-unread').isHidden(), 'A message notification should open the chat and clear its badge');
    await page.evaluate(() => window.__fixture.handlers['broadcast:chat-message']({ payload: { sender: 'Riya', text: 'Seen straight away' } }));
    assert(await page.locator('#chat-unread').isHidden(), 'A message read as it arrives needs no badge');
    await page.getByRole('tab', { name: 'Tasks', exact: true }).click();

    // Reminders: set from chat, listed in the bell, cancelled, and fired by the timer; never posted to the room.
    await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    const sendsBefore = await page.evaluate(() => window.__fixture.calls.filter(call => call.value?.event === 'chat-message').length);
    await page.getByLabel('Message to room').fill('/remind 20m stretch');
    await page.getByLabel('Message to room').press('Enter');
    assert((await page.locator('#chat-messages .local-note').last().innerText()).includes('Reminder set in 20 min'), 'A reminder is confirmed privately in the chat');
    await page.getByLabel('Message to room').fill('/remind break drink water');
    await page.getByLabel('Message to room').press('Enter');
    await page.getByLabel('Message to room').fill('/remind sometime maybe');
    await page.getByLabel('Message to room').press('Enter');
    assert(await page.getByLabel('Message to room').inputValue() === '/remind sometime maybe', 'An unreadable reminder keeps the text for fixing');
    await page.getByLabel('Message to room').fill('');
    assert(await page.evaluate(() => window.__fixture.calls.filter(call => call.value?.event === 'chat-message').length) === sendsBefore, 'Reminders are never sent to the room');
    await page.locator('#notify-summary').click();
    assert((await page.locator('#reminder-list').innerText()).includes('stretch') && (await page.locator('#reminder-list').innerText()).includes('drink water'), 'Upcoming reminders are listed in the bell');
    await page.getByRole('button', { name: 'Cancel reminder: stretch', exact: true }).click();
    assert(!(await page.locator('#reminder-list').innerText()).includes('stretch'), 'A reminder can be cancelled');
    await page.locator('#notify-summary').click();
    assert(await page.evaluate(() => JSON.parse(localStorage.getItem('flow_reminders')).length) === 1, 'Reminders survive a reload');
    await page.getByRole('button', { name: 'Break', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notify-list').textContent.includes('Reminder: drink water'));
    assert(await page.locator('#reminders').isHidden(), 'A fired reminder leaves the list');
    await page.locator('#notify-summary').click();
    await page.getByRole('button', { name: 'Snooze 5 min', exact: true }).click();
    assert((await page.locator('#reminder-list').innerText()).includes('drink water'), 'Snoozing puts the reminder back');
    await page.getByRole('button', { name: 'Cancel reminder: drink water', exact: true }).click();
    await page.locator('#notify-summary').click();
    await page.getByRole('button', { name: 'Focus', exact: true }).click();
    // Asked in words: the assistant's reminder is kept private too.
    await page.route('**/api/ai', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ text: '', reminder: { text: 'review notes', at: new Date(Date.now() + 3 * 60000).toISOString() } }) }));
    await page.getByLabel('Message to room').fill('/ai remind me to review notes in 3 minutes');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#chat-messages .local-note:last-child')?.textContent.includes('review notes'));
    assert(await page.evaluate(() => window.__fixture.calls.filter(call => call.value?.event === 'chat-message').length) === sendsBefore, 'An assistant reminder is not posted to the room');
    await page.unroute('**/api/ai');
    await page.locator('#notify-summary').click();
    await page.getByRole('button', { name: 'Cancel reminder: review notes', exact: true }).click();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.locator('#notify-summary').click();
    await page.evaluate(() => document.getElementById('chat-messages').replaceChildren());
    await page.getByRole('tab', { name: 'Tasks', exact: true }).click();

    await page.getByRole('tab', { name: 'Tasks', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    assert(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected') === 'true', 'Arrow key should activate Chat');
    await page.getByLabel('Message to room').fill('Ready for the next session.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    assert((await page.locator('#chat-messages').innerText()).includes('Ready for the next session.'), 'Chat should render messages');
    await page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    // Two earlier days of focus, for the heatmap.
    await page.evaluate(() => {
        const fixture = window.__fixture, id = fixture.tables.profiles[0].id, day = n => new Date(Date.now() - n * 864e5).toISOString();
        fixture.tables.sessions.push({ id: 'heat-1', user_id: id, mode: 'focus', duration_seconds: 5400, completed_at: day(3) }, { id: 'heat-2', user_id: id, mode: 'focus-partial', duration_seconds: 600, completed_at: day(10) });
    });
    await page.getByRole('button', { name: /, edit your profile$/ }).focus();
    await page.keyboard.press('Enter');
    await visible('#profile-modal');
    // Six months of focus, one square a day: 26 weeks, darker for longer days, with the time on hover.
    await page.locator('#profile-modal .heatmap-grid').waitFor();
    const heat = await page.evaluate(() => {
        const grid = document.querySelector('#profile-modal .heatmap-grid'), cells = [...grid.querySelectorAll('i')];
        const threeDaysAgo = new Date(Date.now() - 3 * 864e5);
        const label = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(threeDaysAgo);
        const longDay = cells.find(cell => cell.dataset.tip.startsWith(label + ' ·'));
        return { cells: cells.length, expected: 25 * 7 + new Date().getDay() + 1, longDay: longDay?.className.split(' ')[0], tip: longDay?.dataset.tip, summary: grid.getAttribute('aria-label'), fits: grid.scrollWidth <= grid.clientWidth };
    });
    assert(heat.cells === heat.expected && heat.longDay === 'l3' && heat.tip.endsWith('1h 30m focused') && heat.fits && heat.summary.includes('6 months'), 'The profile shows six months of focus, one square a day, shaded by time: ' + JSON.stringify(heat));
    const tipCell = page.locator(`#profile-modal .heatmap-grid i[data-tip$="1h 30m focused"]`);
    await tipCell.hover();
    await page.waitForFunction(cell => getComputedStyle(cell, '::after').opacity === '1', await tipCell.elementHandle());
    // A tap shows it too (phones have no hover), and a tap elsewhere hides it.
    await tipCell.click();
    assert(await tipCell.evaluate(cell => cell.classList.contains('tip-open')), 'Tapping a heatmap square should show its time');
    await page.locator('#profile-modal .heatmap figcaption').click();
    assert(await page.locator('#profile-modal .heatmap-grid i.tip-open').count() === 0, 'Tapping elsewhere should hide the heatmap tip');
    await page.screenshot({ path: 'output/playwright/profile-heatmap.png' });
    await page.getByRole('button', { name: 'Close profile', exact: true }).click();
    // Dialogs trap focus and restore it on Escape.
    await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
    await page.getByLabel('Focus (minutes)', { exact: true }).fill('999');
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await visible('#timer-settings-modal');
    assert(await page.locator('#time-display').innerText() === '30:00', 'Invalid durations must not be saved');
    await page.getByRole('button', { name: 'Save Changes', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.activeElement.id) === 'close-timer-settings-btn', 'Tab should wrap within the dialog');
    await page.keyboard.press('Escape');
    assert(await page.evaluate(() => document.activeElement.id) === 'open-timer-settings-btn', 'Dialog should restore focus');

    // The room code in the header copies itself, by mouse or keyboard.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copied = text; } } }));
    const codeButton = page.getByRole('button', { name: 'Copy room code FOCUS6', exact: true });
    await codeButton.click();
    assert(await page.evaluate(() => window.__copied) === 'FOCUS6', 'Clicking the room code should copy it');
    assert((await page.locator('#toast').innerText()) === 'Room code copied.', 'Copying the room code should confirm with a toast');
    await page.evaluate(() => { window.__copied = ''; });
    await codeButton.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__copied === 'FOCUS6');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied'); } } }));
    await codeButton.click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('The room code is FOCUS6'));

    // Clipboard denial falls back to a selectable invite link.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied'); } } }));
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await visible('#invite-modal');
    assert((await page.locator('#invite-link-input').inputValue()).includes('room=FOCUS6'), 'Fallback invite should include room code');
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    // All appearance themes maintain readable body text.
    for (const theme of ['forest', 'midnight', 'warm', 'aqua', 'amethyst', 'desert', 'aurora', 'storm', 'sakura', 'ember', 'dawn', 'daylight', 'glacier', 'mist', 'meadow']) {
        await pickSky(page.getByRole('button', { name: 'Room atmosphere' }), theme);
        // Skies cross-fade, so wait for the ground colour to settle before measuring.
        await page.waitForFunction(() => {
            const style = getComputedStyle(document.body);
            const luminance = color => {
                const rgb = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
                return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
            };
            const a = luminance(style.color), b = luminance(style.backgroundColor);
            return (Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5;
        }, undefined, { timeout: 3000 }).catch(() => { throw new Error(theme + ' body text contrast'); });
    }
    await pickSky(page.getByRole('button', { name: 'Room atmosphere' }), 'forest');

    // Rejected and empty-row writes roll back without erasing input.
    await page.evaluate(() => { window.__fixture.fail = { table: 'tasks', action: 'insert', throw: true }; });
    await page.getByLabel('New shared task').fill('Keep this draft');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('add-task-btn').disabled);
    assert(await page.getByLabel('New shared task').inputValue() === 'Keep this draft', 'Failed insert must preserve text');
    assert(await page.locator('.task-item').count() === 1, 'Failed insert must remove its optimistic row');
    await page.evaluate(() => { window.__fixture.fail = { table: 'tasks', action: 'update', zero: true }; });
    await page.getByRole('button', { name: 'Complete task: Review chapter 4', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.task-item')?.getAttribute('aria-busy') === 'false');
    assert(await page.locator('#room-task-progress-text').innerText() === '0%', 'Denied update must restore previous state');
    await page.evaluate(() => { window.__fixture.fail = { table: 'tasks', action: 'delete', throw: true }; });
    await page.getByRole('button', { name: 'Delete Task', exact: true }).click();
    await page.getByRole('button', { name: 'Delete Task', exact: true }).waitFor();
    assert(await page.locator('.task-item').count() === 1, 'Failed delete must restore its task');

    // Failed initial task reads offer a working retry.
    await page.evaluate(async () => {
        window.__fixture.fail = { table: 'tasks', action: 'select', throw: true };
        await window.__fixture.handlers['postgres_changes:*']();
    });
    await visible('#retry-tasks-btn');
    await page.getByRole('button', { name: 'Retry loading tasks', exact: true }).click();
    await page.locator('#retry-tasks-btn').waitFor({ state: 'hidden' });

    // A click burst while saving creates one task.
    await page.getByLabel('New shared task').fill('One request only');
    await page.evaluate(() => {
        window.__fixture.delay = 250;
        for (let i = 0; i < 20; i++) document.getElementById('new-task-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await page.waitForFunction(() => !document.getElementById('add-task-btn').disabled);
    assert(await page.locator('.task-item').count() === 2, 'Repeated Enter must not duplicate an in-flight insert');
    await page.evaluate(() => { window.__fixture.delay = 0; });

    // Profile failures recover, and markup is rendered as text.
    await page.getByRole('button', { name: /, edit your profile$/ }).click();
    await page.getByLabel('Display name', { exact: true }).fill('<img src=x onerror=alert(1)>');
    await page.getByRole('button', { name: 'Save Name', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('save-profile-name-btn').disabled);
    assert(await page.locator('#my-username img').count() === 0, 'Display names must not create HTML');
    await page.evaluate(() => { window.__fixture.fail = { table: 'profiles', action: 'insert', throw: true }; });
    await page.getByRole('button', { name: 'Save Name', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('save-profile-name-btn').disabled);
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: /, edit your profile$/ }).click();
    await page.getByLabel('Display name', { exact: true }).fill('Alex');
    await page.getByRole('button', { name: 'Save Name', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('save-profile-name-btn').disabled);
    await page.keyboard.press('Escape');

    // Background media accepts actual YouTube hosts, not lookalike domains.
    await page.getByRole('tab', { name: 'Sound', exact: true }).click();
    await page.getByLabel('YouTube video or playlist link').fill('https://youtube.com.attacker.example/watch?v=jfKfPfyJRdk');
    const previousSrc = await page.locator('#youtube-iframe').getAttribute('src');
    assert(previousSrc === null, 'No third-party player should load before someone asks for one');
    await page.getByRole('button', { name: 'Share audio with room', exact: true }).click();
    assert(await page.locator('#youtube-iframe').getAttribute('src') === previousSrc, 'Invalid media URL must not load');
    await page.getByLabel('YouTube video or playlist link').fill('https://youtu.be/jfKfPfyJRdk');
    await page.getByRole('button', { name: 'Share audio with room', exact: true }).click();

    await page.getByRole('button', { name: 'Spotify', exact: true }).click();
    await visible('#spotify-empty');
    assert(await page.locator('#youtube-iframe').getAttribute('src') === 'about:blank', 'Switching provider must unload the previous player');
    const spotifyInput = page.getByLabel('Spotify track, album, or playlist link');
    await spotifyInput.fill('https://open.spotify.com.attacker.example/track/4uLU6hMCjMI75M1A2tKUQC');
    await page.getByRole('button', { name: 'Share audio with room', exact: true }).click();
    await visible('#spotify-empty');
    await spotifyInput.fill('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=test');
    await page.getByRole('button', { name: 'Share audio with room', exact: true }).click();
    await visible('#spotify-iframe');
    assert(await page.locator('#spotify-iframe').getAttribute('src') === 'https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC?theme=0', 'Spotify should use the canonical official embed');
    await page.evaluate(() => window.__fixture.handlers['broadcast:audio-sync']({ payload: { provider: 'spotify', url: 'https://open.spotify.com/album/4uLU6hMCjMI75M1A2tKUQC' } }));
    assert((await page.locator('#spotify-iframe').getAttribute('src')).includes('/album/'), 'Incoming room audio should update the player');
    await page.getByRole('button', { name: 'YouTube', exact: true }).click();
    assert(await page.locator('#spotify-iframe').getAttribute('src') === 'about:blank', 'Returning to YouTube must stop Spotify');

    // Local backend failures show retry feedback without losing the question.
    await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    await page.route('**/api/ai', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"text":"Unavailable"}' }));
    await page.getByLabel('Message to room').fill('/ai Explain gravity');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.locator('#ai-pending').waitFor({ state: 'hidden' });
    assert(await page.getByLabel('Message to room').inputValue() === '/ai Explain gravity', 'Failed AI request should preserve question');
    await page.unroute('**/api/ai');
    await page.route('**/api/ai', route => route.fulfill({ contentType: 'application/json', body: '{"text":"Gravity attracts masses."}' }));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('chat-messages').textContent.includes('Gravity attracts masses.'));
    await page.evaluate(() => { window.__fixture.sendStatus = 'timed out'; });
    await page.getByLabel('Message to room').fill('Retry this message');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('chat-input').value === 'Retry this message');
    // A message the database refused is never sent around it, straight onto the channel.
    assert(!(await page.evaluate(() => window.__fixture.calls.some(call => call.direct && call.value?.payload?.text === 'Retry this message'))), 'A refused message must not fall back to a direct broadcast');
    await page.evaluate(() => { window.__fixture.sendStatus = 'ok'; });

    // Chat formatting: a safe subset of Markdown, built as elements and never parsed as HTML.
    const formatted = await page.evaluate(() => {
        window.__fixture.handlers['broadcast:chat-message']({ payload: { sender: 'AI Assistant', from: 'zz-format', text: 'To get started:\n\n1. **Visit** the site at https://leetcode.com.\n2. Click *Sign Up* and run `npm ci`.\n\nSee [the guide](https://example.com/guide) or [this](javascript:alert(1)). <img src=x onerror=alert(1)>\n- one\n- two' } });
        const body = document.querySelector('#chat-messages .chat-message:last-child .message-body');
        return {
            steps: [...body.querySelectorAll('ol > li')].length, bullets: [...body.querySelectorAll('ul > li')].length,
            bold: body.querySelector('strong')?.textContent, italic: body.querySelector('em')?.textContent, code: body.querySelector('code')?.textContent,
            links: [...body.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href'), a.rel]),
            stars: body.textContent.includes('**'), images: body.querySelectorAll('img, script, iframe').length, text: body.textContent
        };
    });
    assert(formatted.steps === 2 && formatted.bullets === 2 && formatted.bold === 'Visit' && formatted.italic === 'Sign Up' && formatted.code === 'npm ci' && !formatted.stars, 'Chat should render lists, bold, italics and code: ' + JSON.stringify(formatted));
    assert(JSON.stringify(formatted.links.map(link => link.slice(0, 2))) === JSON.stringify([['https://leetcode.com', 'https://leetcode.com/'], ['the guide', 'https://example.com/guide']]) && formatted.links.every(link => link[2].includes('noopener')), 'Only real web addresses become links: ' + JSON.stringify(formatted.links));
    assert(formatted.images === 0 && formatted.text.includes('<img src=x onerror=alert(1)>') && formatted.text.includes('this'), 'Markup in a message stays text');

    // 1,000 incoming messages stay bounded and hostile markup stays inert.
    await page.evaluate(async () => {
        const chat = { handleIncomingMessage: payload => window.__fixture.handlers['broadcast:chat-message']({ payload }) };
        for (let i = 0; i < 1000; i++) chat.handleIncomingMessage({ sender: '<svg onload=alert(1)>', text: '<img src=x onerror=alert(1)> ' + i + 'x'.repeat(500) });
        chat.handleIncomingMessage(null);
    });
    assert(await page.locator('#chat-messages > div').count() === 300, 'Chat history must stay bounded');
    assert(await page.locator('#chat-messages img, #chat-messages svg').count() === 0, 'Chat markup must stay inert');
    await page.getByRole('tab', { name: 'Tasks', exact: true }).click();

    // A dense task list stays usable after repeated reconciliation.
    const taskTiming = await page.evaluate(async () => {
        window.__fixture.savedTasks = structuredClone(window.__fixture.tables.tasks);
        window.__fixture.tables.tasks = Array.from({ length: 500 }, (_, i) => ({
            id: 'stress-' + i, room_id: 'test-room', created_by: 'test-user',
            title: '<img src=x> Task ' + i + 'x'.repeat(70), completed: i % 2 === 0
        }));
        const start = performance.now();
        for (let i = 0; i < 5; i++) await window.__fixture.handlers['postgres_changes:*']();
        return Math.round(performance.now() - start);
    });
    assert(await page.locator('.task-item').count() === 500, 'Task stress rows must not duplicate');
    assert(await page.locator('.task-item img').count() === 0, 'Task titles must stay inert');
    console.log('500 task rows, 5 reconciliations: ' + taskTiming + 'ms');
    await page.evaluate(async () => { window.__fixture.tables.tasks = window.__fixture.savedTasks; await window.__fixture.handlers['postgres_changes:*'](); });


    // Actual local WebRTC negotiation with synthetic media and host-only ICE.
    // Supabase signalling and provider endpoints remain mocked.
    await page.route('**/api/turn-credentials', () => {}); // Deliberately stalled: the client must time out and continue.
    const rtcResult = await page.evaluate(async () => {
        const rtc = await import('/__flow-test/rtc.js');
        const probeVideo = document.createElement('video');
        await rtc.initMedia(probeVideo);
        const NativePeer = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends NativePeer { constructor() { super({ iceServers: [] }); } };
        let remote;
        let local;
        try {
            const turnStart = performance.now();
            await rtc.callUser('outbound-test', () => {});
            const turnFallbackMs = performance.now() - turnStart;
            const offered = window.__fixture.calls.some(call => call.value?.payload?.to === 'outbound-test' && call.value?.payload?.signal?.type === 'offer');
            rtc.removePeer('outbound-test');
            remote = new NativePeer({ iceServers: [] });
            const received = [];
            remote.ontrack = event => received.push(event.track);
            local = await rtc.getOrCreatePeerConnection('loopback-test', () => {});
            const queued = [];
            local.addEventListener('icecandidate', event => {
                if (!event.candidate) return;
                if (remote.remoteDescription) remote.addIceCandidate(event.candidate).catch(error => console.warn('Loopback ICE candidate refused', error));
                else queued.push(event.candidate);
            });
            remote.onicecandidate = event => {
                // Half arrive the old way (one per signal), half as a batch, as from a newer page.
                if (event.candidate) rtc.handleSignal({ from: 'loopback-test', signal: Math.random() < 0.5 ? { type: 'candidate', candidate: event.candidate.toJSON() } : { type: 'candidates', candidates: [event.candidate.toJSON()] } }, () => {});
            };
            remote.addTransceiver('video', { direction: 'recvonly' });
            remote.addTransceiver('audio', { direction: 'recvonly' });
            const offer = await remote.createOffer();
            await remote.setLocalDescription(offer);
            await rtc.handleSignal({ from: 'loopback-test', signal: { type: 'offer', offer: { type: offer.type, sdp: offer.sdp } } }, () => {});
            const answer = window.__fixture.calls.filter(call => call.value?.payload?.to === 'loopback-test' && call.value?.payload?.signal?.type === 'answer').at(-1)?.value.payload.signal.answer;
            if (!answer) throw new Error('No WebRTC answer');
            await remote.setRemoteDescription(answer);
            for (const candidate of queued) await remote.addIceCandidate(candidate);
            await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('Loopback WebRTC did not connect')), 8000);
                const check = () => { if (local.connectionState === 'connected') { clearTimeout(timeout); resolve(); } };
                local.addEventListener('connectionstatechange', check);
                check();
            });
            await new Promise(resolve => setTimeout(resolve, 300)); // the last batch of candidates goes out
            const sent = window.__fixture.calls.filter(call => call.value?.payload?.to === 'loopback-test').map(call => call.value.payload.signal);
            const batches = sent.filter(signal => signal.type === 'candidates');
            return { offered, connected: local.connectionState, tracks: received.length, needsCall: rtc.peerNeedsCall('loopback-test'), turnFallbackMs,
                batched: batches.length > 0 && !sent.some(signal => signal.type === 'candidate') && batches.reduce((n, b) => n + b.candidates.length, 0) > batches.length - 1 };
        } finally {
            remote?.close();
            rtc.removePeer('loopback-test');
            probeVideo.srcObject?.getTracks().forEach(track => track.stop());
            rtc.cleanupDummyStream();
            window.RTCPeerConnection = NativePeer;
        }
    });
    assert(rtcResult.offered && rtcResult.connected === 'connected' && rtcResult.tracks === 2 && !rtcResult.needsCall, 'Local WebRTC must negotiate and deliver audio/video tracks');
    assert(rtcResult.batched, 'Connection candidates go out in batches, not one database message each');
    assert(rtcResult.turnFallbackMs >= 4500 && rtcResult.turnFallbackMs < 10000, 'A stalled TURN provider must not block connection setup indefinitely');

    // Relay credentials last an hour: a call rebuilt later (a laptop waking from sleep) fetches new ones.
    await page.unroute('**/api/turn-credentials');
    let turnFetches = 0;
    await page.route('**/api/turn-credentials', route => { turnFetches++; route.fulfill({ json: { iceServers: [{ urls: 'turn:relay.example.test:3478', username: 'u', credential: 'c' }] } }); });
    const turnRefetch = await page.evaluate(async () => {
        const rtc = await import('/__flow-test/rtc.js?turn-expiry');
        const NativePeer = window.RTCPeerConnection, realNow = Date.now;
        window.RTCPeerConnection = class extends NativePeer { constructor() { super({ iceServers: [] }); } };
        try {
            await rtc.getOrCreatePeerConnection('turn-a', () => {}); rtc.removePeer('turn-a');
            await rtc.getOrCreatePeerConnection('turn-a', () => {}); rtc.removePeer('turn-a');
            Date.now = () => realNow() + 51 * 60 * 1000;
            await rtc.getOrCreatePeerConnection('turn-a', () => {}); rtc.removePeer('turn-a');
        } finally { Date.now = realNow; window.RTCPeerConnection = NativePeer; }
    }).then(() => turnFetches);
    await page.unroute('**/api/turn-credentials');
    assert(turnRefetch === 2, 'Relay credentials are reused within the hour and fetched again after it: ' + turnRefetch);

    // A camera that stops mid-call (sleep, another app) is replaced in the tile and in every call.
    const cameraResult = await page.evaluate(async () => {
        const rtc = await import('/__flow-test/rtc.js');
        const devices = MediaDevices.prototype;
        const original = devices.getUserMedia;
        const NativePeer = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends NativePeer { constructor() { super({ iceServers: [] }); } };
        const camera = () => { const canvas = document.createElement('canvas'); canvas.getContext('2d').fillRect(0, 0, 1, 1); return canvas.captureStream(5); };
        devices.getUserMedia = async () => camera();
        const video = document.createElement('video');
        try {
            await rtc.initMedia(video);
            const pc = await rtc.getOrCreatePeerConnection('camera-test', () => {});
            const old = video.srcObject.getVideoTracks()[0];
            old.stop();
            old.dispatchEvent(new Event('ended')); // stop() alone doesn't fire it; the OS taking the camera does
            await rtc.recoverCamera();
            const fresh = video.srcObject.getVideoTracks()[0];
            const sent = pc.getSenders().find(sender => sender.track?.kind === 'video').track;
            const replaced = fresh !== old && fresh.readyState === 'live' && sent === fresh && rtc.isVideoActive();
            // Live but muted (no frames, as after sleep) for too long: replaced as well. A blip is not.
            const blip = fresh;
            // Firefox never hands a page-made event to a track's listeners, so there the call the
            // timer would make is made here instead, and the results say the timer went untested.
            let muteHeard = false;
            blip.addEventListener('mute', () => { muteHeard = true; });
            Object.defineProperty(blip, 'muted', { configurable: true, value: true });
            blip.dispatchEvent(new Event('mute'));
            await new Promise(resolve => setTimeout(resolve, 1000));
            const keptThroughBlip = video.srcObject.getVideoTracks()[0] === blip;
            if (!muteHeard) await rtc.recoverCamera();
            for (let waited = 0; waited < 5000 && video.srcObject.getVideoTracks()[0] === blip; waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
            const unmuted = video.srcObject.getVideoTracks()[0];
            const replacedMuted = keptThroughBlip && unmuted !== blip && !unmuted.muted && blip.readyState === 'ended'
                && pc.getSenders().find(sender => sender.track?.kind === 'video').track === unmuted;
            // When no camera can be had, it says so instead of showing a black tile marked "on".
            let lost = false;
            rtc.whenCameraLost(() => { lost = true; });
            devices.getUserMedia = async () => { throw new Error('Camera in use'); };
            unmuted.stop();
            unmuted.dispatchEvent(new Event('ended'));
            await rtc.recoverCamera();
            return { replaced, replacedMuted, lost, offAfterLoss: !rtc.isVideoActive(), muteHeard };
        } finally {
            rtc.removePeer('camera-test');
            video.srcObject?.getTracks().forEach(track => track.stop());
            devices.getUserMedia = original;
            window.RTCPeerConnection = NativePeer;
        }
    });
    assert(cameraResult.replaced, 'A camera that stops mid-call must be replaced in the tile and the call');
    assert(cameraResult.replacedMuted, 'A camera muted for seconds must be replaced, and a short mute left alone');
    assert(cameraResult.lost && cameraResult.offAfterLoss, 'A camera that cannot be restarted must show as off');
    if (!cameraResult.muteHeard) skip('camera muted too long, by its timer', 'a page-made mute event never reaches the track\'s listeners here; the replacement itself is checked');

    // Someone drops off without a word (Wi-Fi off) and rejoins: the other side still holds the
    // old call. The new page's call must replace it, and video must flow again within seconds.
    await page.unroute('**/api/turn-credentials');
    await page.route('**/api/turn-credentials', route => route.fulfill({ status: 503, body: '' }));
    const rejoin = await page.evaluate(async () => {
        const danny = await import('/__flow-test/rtc.js?danny'), me = await import('/__flow-test/rtc.js?me'), meAgain = await import('/__flow-test/rtc.js?me-again');
        const NativePeer = window.RTCPeerConnection, calls = window.__fixture.calls, push = calls.push;
        window.RTCPeerConnection = class extends NativePeer { constructor() { super({ iceServers: [] }); } };
        // Each page sees the other as one user id: Danny is 'danny', I'm 'me' (whichever page I'm on).
        let mine = me, cutOff = false, dropAll = false;
        calls.push = entry => {
            const { to, signal } = entry.value.payload;
            if (dropAll) return 0;
            setTimeout(() => {
                if (to === 'me' && !cutOff) mine.handleSignal({ from: 'danny', signal }, gotMine);
                if (to === 'danny') danny.handleSignal({ from: 'me', signal }, gotDanny);
            }, 20);
            return 0;
        };
        let mineStream, dannyStream;
        const gotMine = (_id, stream) => { mineStream = stream; }, gotDanny = (_id, stream) => { dannyStream = stream; };
        const live = (getStream, connected) => new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('No video after a rejoin')), 8000);
            const check = () => { if (connected() && getStream()?.getVideoTracks().some(t => t.readyState === 'live')) { clearTimeout(timeout); resolve(); } else setTimeout(check, 100); };
            check();
        });
        const videos = [];
        try {
            for (const page of [danny, me, meAgain]) { const v = document.createElement('video'); videos.push(v); await page.initMedia(v); }
            await me.callUser('danny', gotMine);
            await live(() => mineStream, () => me.isPeerConnected('danny'));
            const firstConnected = true;
            // Wi-Fi off: my old page goes silent. Danny's side still thinks the call is up.
            cutOff = true;
            me.removePeer('danny');
            const dannyOld = await danny.getOrCreatePeerConnection('me', gotDanny);
            // I rejoin on a fresh page and call.
            mine = meAgain; mineStream = null; cutOff = false;
            await meAgain.callUser('danny', gotMine);
            await live(() => mineStream, () => meAgain.isPeerConnected('danny') && danny.isPeerConnected('me'));
            const replaced = (await danny.getOrCreatePeerConnection('me', gotDanny)) !== dannyOld;
            // A call whose offer is lost never connects; after 15 seconds it counts as needing a new call.
            meAgain.removePeer('danny'); danny.removePeer('me');
            dropAll = true;
            await meAgain.callUser('danny', gotMine);
            const stuckNow = meAgain.peerNeedsCall('danny');
            const realNow = Date.now;
            Date.now = () => realNow() + 16000;
            const stuckLater = meAgain.peerNeedsCall('danny');
            Date.now = realNow;
            return { firstConnected, replaced, stuckNow, stuckLater };
        } finally {
            calls.push = push;
            for (const page of [danny, me, meAgain]) { page.removePeer('danny'); page.removePeer('me'); page.cleanupDummyStream(); }
            videos.forEach(v => v.srcObject?.getTracks().forEach(t => t.stop()));
            window.RTCPeerConnection = NativePeer;
        }
    });
    assert(rejoin.firstConnected && rejoin.replaced, 'After a silent drop and rejoin, the old call is replaced and video flows: ' + JSON.stringify(rejoin));
    assert(!rejoin.stuckNow && rejoin.stuckLater, 'A call whose offer was lost is retried after 15 seconds: ' + JSON.stringify(rejoin));

    // A network change (another Wi-Fi): the call moves over with an ICE restart and keeps its video,
    // without a new call. And a call nothing arrives on is dead, whatever state it reports.
    const network = await page.evaluate(async () => {
        const danny = await import('/__flow-test/rtc.js?net-danny'), me = await import('/__flow-test/rtc.js?net-me');
        const NativePeer = window.RTCPeerConnection, calls = window.__fixture.calls, push = calls.push;
        window.RTCPeerConnection = class extends NativePeer { constructor() { super({ iceServers: [] }); } };
        calls.push = entry => {
            const { to, signal } = entry.value.payload;
            setTimeout(() => (to === 'me' ? me : danny).handleSignal({ from: to === 'me' ? 'danny' : 'me', signal }, to === 'me' ? got : () => {}), 20);
            return 0;
        };
        let stream;
        const got = (_id, s) => { stream = s; };
        const until = (ok, what) => new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(what)), 8000);
            const check = () => { if (ok()) { clearTimeout(timeout); resolve(); } else setTimeout(check, 100); };
            check();
        });
        const ufrag = pc => /a=ice-ufrag:(\S+)/.exec(pc.remoteDescription?.sdp || '')?.[1];
        const videos = [];
        const realNow = Date.now;
        try {
            for (const side of [danny, me]) { const v = document.createElement('video'); videos.push(v); await side.initMedia(v); }
            await me.callUser('danny', got);
            await until(() => me.isPeerConnected('danny') && stream?.getVideoTracks().some(t => t.readyState === 'live'), 'No first call');
            const mine = await me.getOrCreatePeerConnection('danny', got), theirs = await danny.getOrCreatePeerConnection('me', () => {});
            const before = ufrag(theirs);
            me.restartCalls();
            await until(() => ufrag(theirs) !== before && me.isPeerConnected('danny') && danny.isPeerConnected('me'), 'The restart did not reconnect');
            const restarted = (await me.getOrCreatePeerConnection('danny', got)) === mine && stream.getVideoTracks().some(t => t.readyState === 'live');
            // Traffic arriving: healthy. A tab that wasn't sampled for a minute is not "silent".
            await me.sampleCalls(); await new Promise(r => setTimeout(r, 1500)); await me.sampleCalls();
            const healthy = !me.peerNeedsCall('danny');
            Date.now = () => realNow() + 60000;
            const unsampledOk = !me.peerNeedsCall('danny');
            Date.now = realNow;
            // Nothing arriving for over ten seconds while it still says "connected": needs a new call.
            mine.getStats = async () => new Map([['t', { type: 'transport', bytesReceived: 42 }]]);
            await me.sampleCalls();
            Date.now = () => realNow() + 11000;
            await me.sampleCalls();
            const silentDead = me.isPeerConnected('danny') && me.peerNeedsCall('danny');
            return { restarted, healthy, unsampledOk, silentDead };
        } finally {
            Date.now = realNow;
            calls.push = push;
            for (const side of [danny, me]) { side.removePeer('danny'); side.removePeer('me'); side.cleanupDummyStream(); }
            videos.forEach(v => v.srcObject?.getTracks().forEach(t => t.stop()));
            window.RTCPeerConnection = NativePeer;
        }
    });
    assert(network.restarted, 'A network change restarts the same call, and its video keeps flowing: ' + JSON.stringify(network));
    assert(network.healthy && network.unsampledOk, 'A call with traffic arriving is left alone, even after a long gap between checks: ' + JSON.stringify(network));
    assert(network.silentDead, 'A call nothing arrives on for ten seconds is replaced, even if it says connected: ' + JSON.stringify(network));

    // 16 simulated participants exercise tile creation and name handling.
    await page.evaluate(() => {
        for (let i = 0; i < 16; i++) window.__fixture.handlers['presence:join']({ key: 'zz-test-' + i, newPresences: [{ username: '<img src=x> Partner ' + i, isDummyMedia: true }] });
    });
    assert(await page.locator('.video-wrapper').count() === 17, 'Participant joins must create one tile each');
    assert(await page.locator('#video-grid img').count() === 0, 'Participant names must stay inert');
    // A muted partner shows a crossed-out mic by their name, and it goes when they unmute.
    const join = presence => page.evaluate(p => window.__fixture.handlers['presence:join']({ key: 'zz-test-1', newPresences: [p] }), presence);
    await join({ username: 'Partner 1', isDummyMedia: true, micOff: true });
    assert(await page.locator('#name-tag-zz-test-1 .mic-off[aria-label="Muted"] svg').count() === 1, 'A muted partner shows the muted mic on their tile');
    await join({ username: 'Partner 1', isDummyMedia: true, micOff: false });
    assert(await page.locator('#name-tag-zz-test-1 .mic-off').count() === 0, 'The muted mic goes when they unmute');
    // Pinning: the pinned tile takes the stage, the rest become small tiles; only one at a time.
    const pinOf = id => page.locator(`#video-wrapper-${id} .tile-pin`);
    await pinOf('zz-test-3').click();
    await pinOf('zz-test-5').click();
    // Tests run with reduced motion, whose 0.01ms transitions still take a frame or two to land on a slow machine.
    // fixmyslop-ignore[slop/empty-catch]: a wait, not a check; the assert on `pinned` below fails with a clear message if it never lands.
    await page.waitForFunction(() => document.getElementById('video-wrapper-zz-test-5').getBoundingClientRect().top < document.getElementById('video-wrapper-local').getBoundingClientRect().top, undefined, { timeout: 3000 }).catch(() => {});
    const pinned = await page.evaluate(async () => {
        const big = document.getElementById('video-wrapper-zz-test-5'), small = document.getElementById('video-wrapper-zz-test-3');
        return { only: document.querySelectorAll('.video-wrapper.pinned').length === 1 && big.classList.contains('pinned'), first: big.getBoundingClientRect().top < document.getElementById('video-wrapper-local').getBoundingClientRect().top,
            bigger: big.getBoundingClientRect().width > 3 * small.getBoundingClientRect().width, label: big.querySelector('.tile-pin').textContent };
    });
    assert(pinned.only && pinned.first && pinned.bigger && pinned.label === 'Unpin', 'A pinned tile is the one big tile, first on the stage: ' + JSON.stringify(pinned));
    await page.screenshot({ path: 'output/playwright/pinned-tile.png' });
    await pinOf('zz-test-5').click();
    assert(await page.locator('#video-grid.has-pin, .video-wrapper.pinned').count() === 0, 'Unpinning returns the usual grid');
    await pinOf('zz-test-7').click(); // they leave below; the pin must go with them
    await page.context().setOffline(true);
    await visible('#network-banner');
    await page.context().setOffline(false);

    // Failed channel tracking retries and returns to a connected state.
    const channelCount = await page.evaluate(() => {
        window.__fixture.trackFailures = 1;
        const count = window.__fixture.channelCount;
        window.__fixture.status('CHANNEL_ERROR');
        return count;
    });
    await page.waitForFunction(previous => window.__fixture.channelCount >= previous + 2 && document.getElementById('connection-status').textContent === 'Connected', channelCount);
    // A reconnect re-sends your camera as it is now, not as it was when you joined.
    assert(await page.evaluate(() => window.__fixture.tracked.isDummyMedia === (document.getElementById('toggle-cam').getAttribute('aria-pressed') !== 'true')), 'A reconnect must carry your current camera state');

    // Presence leave/rejoin preserves the returning tile through the grace period.
    await page.clock.install();
    await page.evaluate(() => {
        for (let i = 0; i < 16; i++) window.__fixture.handlers['presence:leave']({ key: 'zz-test-' + i });
        window.__fixture.handlers['presence:join']({ key: 'zz-test-0', newPresences: [{ username: 'Returning partner', isDummyMedia: true }] });
    });
    assert(await page.locator('.video-wrapper.left .left-note').count() === 15 && await page.locator('#count').innerText() === '2', 'A departure should show on the tile and in the count at once');
    assert(await page.locator('#video-wrapper-zz-test-0.left').count() === 0, 'A returning partner must not be shown as gone');
    await page.clock.fastForward(18001);
    assert(await page.locator('.video-wrapper').count() === 2, 'Only genuinely departed participants should be removed');
    assert(await page.locator('#video-grid.has-pin').count() === 0, 'A pinned partner who leaves takes the pin with them');
    // An explicit goodbye needs no presence event at all: the tile says so and clears within seconds.
    await page.evaluate(() => window.__fixture.handlers['broadcast:bye']({ payload: { userId: 'zz-test-0' } }));
    assert(await page.locator('#video-wrapper-zz-test-0.left .left-note').count() === 1 && await page.locator('#count').innerText() === '1', 'A goodbye should show on the tile and drop the count at once');
    await page.clock.fastForward(4100);
    assert(await page.locator('.video-wrapper').count() === 1, 'A tile should clear a few seconds after a goodbye');
    // Neither presence nor a goodbye (a crashed browser): silence plus a dead call still clears the tile.
    await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-crashed', newPresences: [{ username: 'Crashed', isDummyMedia: true }] }));
    await page.clock.fastForward(60000);
    assert(await page.locator('#video-wrapper-zz-crashed').count() === 1, 'A quiet minute alone must not remove anyone');
    await page.clock.fastForward(50000);
    // The room's five-second check started before this fake clock was installed, so it runs in real time.
    await page.waitForFunction(() => !document.getElementById('video-wrapper-zz-crashed'), undefined, { timeout: 20000 }).catch(() => { throw new Error('A partner who vanished without a word should be cleared'); });

    await page.getByRole('button', { name: 'Start timer', exact: true }).click();
    await page.clock.fastForward(61000);
    const elapsedTime = await page.locator('#time-display').innerText();
    assert(['28:59', '28:58'].includes(elapsedTime), 'Timer should follow elapsed wall time after throttled ticks');
    await page.getByRole('button', { name: /, edit your profile$/ }).click();
    await page.waitForFunction(() => document.getElementById('profile-today-value')?.textContent === '1m');
    assert((await page.locator('#my-focus-time').textContent()).includes('1m'), 'Card and open profile must agree on live focus');
    await page.clock.fastForward(60000);
    await page.waitForFunction(() => document.getElementById('profile-today-value')?.textContent === '2m');
    await page.screenshot({ path: 'output/playwright/profile-live-focus.png' });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Pause timer', exact: true }).click();
    await page.waitForFunction(() => window.__fixture.tables.sessions.some(row => row.mode === 'focus-partial' && row.duration_seconds >= 120));
    await page.clock.fastForward(60000);
    assert((await page.locator('#my-focus-time').textContent()).includes('2m'), 'Paused time must not count as focus, and saved time must not count twice');
    await page.getByRole('button', { name: 'Reset timer', exact: true }).click();

    // Local timer rejects malformed peer state and completes without waiting 25 minutes.
    await page.evaluate(async () => {
        window.__fixture.handlers['broadcast:timer-updated']({ payload: { mode: 'unknown', timeLeft: -1, isRunning: true } });
    });
    assert(await page.locator('#time-display').innerText() === '30:00', 'Malformed peer state must be ignored');
    await page.evaluate(() => { window.__fixture.handlers['broadcast:timer-updated']({ payload: { mode: 'focus', timeLeft: 0, duration: 60, isRunning: true } }); });
    await visible('#timer-alert-modal');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    assert(await page.locator('#rounds i.done').count() === 1 && await page.locator('.mode-btn.active').innerText() === 'Break', 'A finished focus block should fill one round and move to a break');

    // The paused stretch was saved as partial focus. (The block that ran out here lasted under a
    // second, so whether it is long enough to store varies; it is never stored twice.)
    await page.waitForFunction(() => { const modes = window.__fixture.tables.sessions.map(row => row.mode); return modes.includes('focus-partial') && modes.filter(mode => mode === 'focus').length <= 1; });
    await page.getByRole('button', { name: /, edit your profile$/ }).click();
    await page.waitForFunction(() => document.getElementById('profile-today-value')?.textContent === '2m');
    assert((await page.locator('#my-focus-time').textContent()).includes('2m'), 'Saved focus must replace live focus without double counting');
    await page.keyboard.press('Escape');

    // Leave supports cancellation and keeps the session active.
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await visible('#leave-modal');
    await page.getByRole('button', { name: 'Stay in room', exact: true }).click();
    await visible('#app');

    for (const width of [1440, 1024, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await fitsViewport();
        await visible('#timer-toggle-btn');
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'output/playwright/stress-room-mobile.png', fullPage: true });
    await page.getByRole('tab', { name: 'Tasks' }).click(); // the break that just started brought chat forward
    await page.getByRole('button', { name: 'Delete Task', exact: true }).first().click();
    await page.getByRole('button', { name: 'Delete Task', exact: true }).first().click();
    assert(await page.locator('.task-item').count() === 0, 'Delete should remove the task');
    // Hosting goes back to someone else, so leaving is a plain leave, as for any guest.
    await page.evaluate(() => {
        const fixture = window.__fixture, room = fixture.tables.rooms.find(row => row.room_code === 'FOCUS6');
        if (room) room.created_by = 'zz-other-host';
        fixture.handlers['broadcast:host-changed']({ payload: { host: 'zz-other-host', name: 'Riya' } });
    });
    await page.waitForFunction(() => document.getElementById('timer-toggle-btn').disabled);
    await page.getByRole('button', { name: 'Leave', exact: true }).click();

    const cleanup = await page.evaluate(async () => {
        const tracks = document.getElementById('local-video').srcObject.getTracks();
        const freshRtc = await import('/__flow-test/rtc.js?cleanup-race');
        const pendingPeer = freshRtc.getOrCreatePeerConnection('cancelled-peer', () => {}).then(() => false, () => true);
        freshRtc.cleanupMedia();
        const cancelledPeer = await pendingPeer;
        const count = window.__fixture.channelCount;
        document.getElementById('confirm-leave-btn').click();
        window.__fixture.status('CLOSED');
        return { ended: tracks.every(track => track.readyState === 'ended'), disconnected: window.__fixture.untracked, noReconnect: count === window.__fixture.channelCount, cancelledPeer };
    });
    assert(cleanup.ended && cleanup.disconnected && cleanup.noReconnect && cleanup.cancelledPeer, 'Leaving must stop tracks and prevent channel resurrection');
    await visible('#join-modal');
    await fitsViewport();
    await page.screenshot({ path: 'output/playwright/after-lobby-mobile.png', fullPage: true });
    await page.waitForFunction(() => document.getElementById('room-code-input').value === 'FOCUS6' && document.getElementById('room-pin-input').value === '');
    // The room saved a 45-minute block that was already running a minute ago (sql/017): rejoining puts it back.
    await page.evaluate(() => window.__fixture.tables.rooms.push({ id: 'saved-room', room_code: 'FOCUS6', created_by: 'zz-owner', timer: {
        mode: 'focus', isRunning: true, timeLeft: 2700, duration: 2700, sessionCount: 0, autoAdvance: true,
        durations: { focus: 2700, shortBreak: 300, longBreak: 900 }, at: new Date(Date.now() - 60000).toISOString() } }));
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await visible('#app');
    await page.waitForFunction(() => !document.getElementById('new-task-input').disabled);
    assert(await page.locator('.video-wrapper').count() === 1, 'Rejoining should start with fresh participant tiles');
    await page.waitForFunction(() => document.body.dataset.timer === 'focus' && /^4[34]:\d\d$/.test(document.getElementById('time-display').textContent));
    // When a block ends, the break starts by itself: nobody has to own that click.
    await page.evaluate(() => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', mode: 'focus', duration: 2700, timeLeft: 2, isRunning: true } }));
    await page.waitForFunction(() => document.body.dataset.timer === 'break', undefined, { timeout: 8000 });
    assert((await page.locator('#timer-alert-msg').innerText()).includes('The break has started.'), 'The end-of-block note says the break has begun');
    await page.locator('#close-timer-alert-btn').click();
    // On a break, chat comes forward; when focus starts again, the tab you had comes back.
    const activeTab = () => page.locator('.tab-btn.active').innerText();
    const sync = payload => page.evaluate(value => window.__fixture.handlers['broadcast:timer-updated']({ payload: { action: 'sync', ...value } }), payload);
    assert(await activeTab() === 'Chat' && await page.locator('#chat-input').getAttribute('placeholder') === 'On a break. Say hi…', 'A break brings chat forward');
    await sync({ mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: true });
    await page.waitForFunction(() => document.body.dataset.timer === 'focus');
    assert(await activeTab() === 'Tasks' && await page.locator('#chat-input').getAttribute('placeholder') === 'Write to your room…', 'Focus puts back the tab you had');
    // A tab you pick yourself during the break stays.
    await sync({ mode: 'shortBreak', duration: 300, timeLeft: 300, isRunning: true });
    await page.waitForFunction(() => document.body.dataset.timer === 'break');
    await page.getByRole('tab', { name: 'Sound' }).click();
    await sync({ mode: 'focus', duration: 1500, timeLeft: 1500, isRunning: true });
    await page.waitForFunction(() => document.body.dataset.timer === 'focus');
    assert(await activeTab() === 'Sound', 'Your own choice of tab is kept');
    await page.getByRole('tab', { name: 'Tasks' }).click();
    // A guest can't pause the room's timer (only the host runs it); they just leave.
    assert(await page.locator('#timer-toggle-btn').isDisabled(), 'A guest cannot pause the timer');
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await page.getByRole('button', { name: 'Leave room', exact: true }).click();
    await visible('#join-modal');
    // Phones show one card at a time, and a left room's code waiting means Join comes first; Start is a tap away.
    assert(await page.locator('[data-card="join"]').isVisible() && await page.locator('[data-card="start"]').isHidden(), 'On a phone, Home opens on Join when a code is waiting');
    await page.locator('.home-switch label', { hasText: 'Start' }).click();
    assert(await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight), 'Home is one block: the page never scrolls');
    // The heatmap doesn't fit a phone inline, so it opens as a panel inside the block, and still nothing scrolls.
    await page.goto(origin + '/room.html?history');
    await page.getByRole('button', { name: 'Last 6 months', exact: true }).click();
    assert(await page.locator('#home-year').isVisible() && await page.evaluate(() => { const modal = document.getElementById('join-modal'); return modal.scrollHeight <= modal.clientHeight && document.scrollingElement.scrollHeight <= innerHeight; }), 'The heatmap panel opens without making Home scroll');
    await page.keyboard.press('Escape');
    assert(await page.locator('#home-year').isHidden(), 'Escape puts the heatmap away');
    await page.goto(origin + '/room.html');
    await page.locator('.home-switch label', { hasText: 'Start' }).click();
    await page.evaluate(() => { window.__fixture.collision = true; });
    await page.getByRole('button', { name: 'Create a room', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('host-btn').disabled);
    assert(await page.evaluate(() => window.__fixture.calls.filter(call => call.table === 'rooms' && call.action === 'select').length) === 5, 'Room code collisions must stop after five attempts');
    await page.evaluate(() => { window.__fixture.collision = false; });
    await page.getByRole('button', { name: 'Create a room', exact: true }).click();
    await visible('#app');

    // Study-groups board: hosting opens a listed room, and the host can close seats and remove people.
    await page.goto(origin + '/groups.html');
    await page.locator('.group-empty').first().waitFor();
    for (const width of [1440, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });
    // An empty board is one invitation, not two empty lists: it fills in an evening and puts you in the topic field.
    assert(await page.locator('.group-empty').count() - await page.locator('[hidden] .group-empty').count() === 1, 'An empty board shows a single invitation');
    await page.getByRole('button', { name: /^Host one (tonight|tomorrow night)$/ }).click();
    assert(await page.getByLabel('Later').isChecked() && (await page.locator('#host-start').inputValue()).endsWith('T20:00') && await page.locator('#host-submit').innerText() === 'Put it on the board'
        && await page.evaluate(() => document.activeElement.id === 'host-topic'), 'Hosting from an empty board starts with the time filled in');
    await page.getByLabel('Now', { exact: true }).check();
    await page.getByRole('button', { name: 'Open a room', exact: true }).click();
    assert(new URL(page.url()).pathname === '/groups.html', 'Hosting needs a topic');
    await page.getByLabel('What are you studying?').fill('<b>Linear algebra</b> problem set');
    await page.getByLabel('Subject', { exact: true }).selectOption('maths');
    await page.getByLabel('Cameras', { exact: true }).selectOption('off');
    // WebKit ignores clicks while its "fill this in" bubble from the empty attempt is still up, so try a few times.
    for (let tries = 0; tries < 5 && new URL(page.url()).pathname === '/groups.html'; tries++) {
        await page.getByRole('button', { name: 'Open a room', exact: true }).click();
        // fixmyslop-ignore[slop/empty-catch]: a timeout here means try the click again; the waitForURL after the loop fails the test.
        await page.waitForURL(url => url.pathname === '/room.html', { timeout: 2000 }).catch(() => {});
    }
    await page.waitForURL(url => url.pathname === '/room.html');
    await page.waitForFunction(() => window.__fixture.tables.open_rooms.length === 1 && !document.getElementById('new-task-input').disabled);
    assert(await page.evaluate(() => { const row = window.__fixture.tables.open_rooms[0]; return row.seats === 4 && row.seats_taken === 1 && row.host_id === 'test-user' && row.subject === 'maths' && row.camera === 'off' && row.timer_mode === 'focus' && row.closed === false; }) && await page.evaluate(() => window.__fixture.calls.filter(call => call.table === 'open_rooms' && call.payload).every(call => !('last_seen' in call.payload))), 'A hosted room should be listed with its details, and never send its own last-seen time');
    await page.getByRole('button', { name: 'Room settings', exact: true }).click();
    await visible('#board-unlist-btn');
    await page.getByLabel('Stop new people joining').check();
    await page.waitForFunction(() => window.__fixture.tables.open_rooms[0].closed === true);
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    // The room's creator can remove someone; the database call comes first, then the nudge to their browser.
    await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-guest', newPresences: [{ username: 'Guest', isDummyMedia: true }] }));
    await page.locator('#video-wrapper-zz-guest').hover();
    await page.getByRole('button', { name: 'Remove Guest from the room', exact: true }).click();
    await visible('#remove-modal');
    await page.getByRole('button', { name: 'Remove from room', exact: true }).click();
    await page.waitForFunction(() => window.__fixture.calls.some(call => call.name === 'remove_participant') && window.__fixture.calls.some(call => call.value?.event === 'removed' && call.value.payload.userId === 'zz-guest'));
    // A "removed" message is only believed once the database agrees.
    await page.evaluate(() => window.__fixture.handlers['broadcast:removed']({ payload: { userId: 'test-user' } }));
    await page.waitForFunction(() => window.__fixture.calls.filter(call => call.name === 'join_room').length >= 2);
    assert(await page.locator('#app').isVisible(), 'A forged removal message must not eject anyone');
    // As host, with someone else here, leaving asks what happens to the room; "Just leave" takes the listing down.
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await visible('#leave-host');
    assert(await page.locator('#leave-handover-row').isVisible() && await page.getByRole('button', { name: 'Step away', exact: true }).isVisible(), 'Handing over is offered when others are here; stepping away is the safe default');
    await page.getByText('End the room for everyone', { exact: true }).click();
    assert((await page.locator('#leave-end-text').innerText()).includes('comes off the board'), 'Ending says plainly that the listing goes');
    await page.getByText('Step away', { exact: true }).click();
    assert((await page.locator('#leave-away-text').innerText()).includes('hosts for now'), 'Stepping away says someone hosts for now');
    // Leaving loads a new page; keep what the board held as this one closed.
    await page.evaluate(() => addEventListener('pagehide', () => sessionStorage.setItem('test-board', JSON.stringify(window.__fixture.tables.open_rooms))));
    await page.getByRole('button', { name: 'Step away', exact: true }).click();
    await visible('#join-modal');
    assert(await page.evaluate(() => { const board = JSON.parse(sessionStorage.getItem('test-board') || '[]'); return board.length === 1 && !!board[0].away_until; }), 'Stepping away keeps the room on the board');
    assert((await page.locator('#lobby-recap').innerText()).startsWith('Last session:'), 'The lobby should recap the session just left');
    await page.locator('#lobby-board a').waitFor();

    // Handing a room over: the new host is chosen in the leave dialog, and the database does the rest.
    const enterNewRoom = async () => {
        await page.locator('input[name="audience"][value="private"]').check();
        await page.getByRole('button', { name: 'Create a room', exact: true }).click();
        // On a fresh lobby page the task box starts enabled and the host flag is set on click, before joining
        // begins, so those alone can pass too early. The room's presence handler only exists once it's in.
        await page.waitForFunction(() => typeof window.__fixture.handlers['presence:join'] === 'function' && !document.getElementById('new-task-input').disabled && document.body.classList.contains('is-host'));
        await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-next', newPresences: [{ username: 'Riya', isDummyMedia: true }] }));
    };
    await enterNewRoom();
    assert(await page.locator('#video-wrapper-local .host-badge').isVisible(), 'The host is marked on their tile');
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    assert(await page.locator('#leave-new-host').inputValue() === 'zz-next', 'The person here is offered as the new host');
    await page.getByText('End the room for everyone', { exact: true }).click();
    assert(await page.getByRole('button', { name: 'End room for everyone', exact: true }).isVisible(), 'The button says what will happen');
    // The radio itself: the middle of its label is the new-host menu in some layouts (Firefox).
    await page.locator('input[name="leave-choice"][value="handover"]').check();
    // Leaving loads a new page, so keep this page's record of calls across it.
    await page.evaluate(() => addEventListener('pagehide', () => sessionStorage.setItem('test-rpcs', JSON.stringify(window.__fixture.calls.filter(call => call.action === 'rpc').map(call => call.name)))));
    await page.getByRole('button', { name: 'Hand over and leave', exact: true }).click();
    await visible('#join-modal');
    assert(await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-rpcs') || '[]').includes('transfer_host')), 'Leaving as host hands the room over');

    // The database says someone else is host now: confirmed first, then shown to everyone.
    // A video can take any time to start; waiting for it once left people outside the room.
    await page.evaluate(() => { HTMLMediaElement.prototype.play = () => new Promise(() => {}); });
    await enterNewRoom();
    const hostReads = () => page.evaluate(() => window.__fixture.calls.filter(call => call.table === 'rooms' && call.action === 'select').length);
    const readsBefore = await hostReads();
    await page.evaluate(() => window.__fixture.handlers['broadcast:host-changed']({ payload: { host: 'zz-next', name: 'Riya' } }));
    assert(await hostReads() > readsBefore, 'A host change is checked with the database');
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, window.__fixture.delay))); // queued behind the database's answer
    assert(await page.evaluate(() => document.body.classList.contains('is-host')), 'A host change the database does not confirm is ignored');

    // The host steps away: someone here hosts for now, and gives it back when the host returns.
    await page.evaluate(() => {
        Object.assign(window.__fixture.tables.rooms.at(-1), { created_by: 'zz-next', host_away: true, acting_host: null });
        window.__fixture.handlers['broadcast:host-changed']({ payload: { host: '', name: '' } });
    });
    await page.waitForFunction(() => document.querySelector('#video-wrapper-local .host-badge'));
    assert(await page.evaluate(() => window.__fixture.tables.rooms.at(-1).acting_host === 'test-user' && !document.body.classList.contains('is-host')), 'Someone standing in is shown as host, without the host\'s powers');
    assert((await page.locator('#notify-list').textContent()).includes('You’re the room host for now.'), 'They are told they host for now');
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    assert((await page.locator('#leave-text').innerText()).includes('hosting for now') && await page.locator('#leave-host').isHidden(), 'Someone standing in is told what leaving does');
    await page.getByRole('button', { name: 'Stay in room', exact: true }).click();
    await page.evaluate(() => {
        Object.assign(window.__fixture.tables.rooms.at(-1), { host_away: false, acting_host: null });
        window.__fixture.handlers['broadcast:host-changed']({ payload: { host: 'zz-next', name: 'Riya' } });
    });
    await page.waitForFunction(() => document.querySelector('#video-wrapper-zz-next .host-badge') && !document.querySelector('#video-wrapper-local .host-badge'));
    assert((await page.locator('#notify-list').textContent()).includes('Riya is back and hosting again.'), 'The host gets the role back on return');
    await page.evaluate(() => { window.__fixture.tables.rooms.at(-1).created_by = 'test-user'; window.__fixture.handlers['broadcast:host-changed']({ payload: { host: 'test-user', name: 'Alex' } }); });
    await page.waitForFunction(() => document.body.classList.contains('is-host'));
    await page.evaluate(() => {
        window.__fixture.tables.rooms.at(-1).created_by = 'zz-next';
        window.__fixture.handlers['broadcast:host-changed']({ payload: { host: 'zz-next', name: 'Riya' } });
    });
    await page.waitForFunction(() => !document.body.classList.contains('is-host'));
    assert(await page.locator('#video-wrapper-zz-next .host-badge').isVisible() && await page.locator('#video-wrapper-local .host-badge').count() === 0, 'The new host is marked, and the old one is not');
    await page.evaluate(() => window.__fixture.handlers['broadcast:host-changed']({ payload: { host: 'zz-next', name: 'Riya', from: 'zz-next' } }));
    assert(await page.locator('#leave-host').isHidden(), 'Someone who is not host just leaves');

    // The host ends the room: everyone goes back Home quietly, with a calm note.
    await page.evaluate(() => { window.__fixture.rpcError = 'Room ended'; window.__fixture.handlers['broadcast:room-ended']({ payload: {} }); });
    await page.waitForURL(url => url.pathname === '/room.html' && !url.searchParams.get('room'));
    await visible('#join-modal');
    assert((await page.locator('#lobby-recap').innerText()).includes('The host ended the room') && await page.locator('#lobby-error').isHidden(), 'An ended room is a note, not an error');
    // An old link to that room says what happened, not that the connection is broken.
    await page.evaluate(() => { window.__fixture.rpcError = 'Room ended'; });
    await page.getByLabel('Room code', { exact: true }).fill('ENDED1');
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('lobby-error').textContent.includes('This room was ended by its host.'));
    assert(await page.getByRole('button', { name: 'Start a new room', exact: true }).isVisible(), 'It offers the way on');
    await page.evaluate(() => { window.__fixture.rpcError = null; document.getElementById('lobby-error').classList.add('hidden'); document.getElementById('room-code-input').value = ''; });

    // A new account names itself first, and Home greets it by that name straight away.
    await page.evaluate(() => localStorage.removeItem('flow_named'));
    await page.goto(origin + '/room.html?fresh');
    await page.getByRole('heading', { name: 'First, what should we call you?' }).waitFor();
    await page.getByLabel('Your name', { exact: true }).fill('Sam');
    await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('join-title').textContent === 'Hi, Sam.');
    assert(await page.locator('#home-avatar').innerText() === 'S', 'Home shows the name chosen on the welcome step, not the email');
    await page.goto(origin + '/room.html');
    await visible('#join-modal');

    // Home: who you are, and one place to start a private room, open a listed one, join by code, or sit in a group.
    assert(await page.locator('#join-title').innerText() === 'Hi, Alex.', 'Home should greet the signed-in person by name');
    assert(await page.locator('#stats-link').isHidden(), 'Only the owner sees the link to /stats');
    await page.evaluate(() => localStorage.setItem('fixture-admin', '1'));
    await page.goto(origin + '/room.html');
    await visible('#stats-link');
    assert(await page.locator('#stats-link').getAttribute('href') === '/stats.html');
    await page.evaluate(() => localStorage.removeItem('fixture-admin'));
    // The atmosphere can be changed from Home, without entering a room, and it's kept.
    await pickSky(page.locator('#home-theme-picker'), 'sakura');
    assert(await page.evaluate(() => document.documentElement.dataset.theme === 'sakura'), 'Home changes the atmosphere');
    // Pointing at a sky previews it; Escape puts the chosen one back.
    await page.locator('#home-theme-picker').click();
    await page.locator('#home-theme-picker + [role="listbox"] [data-value="ember"]').hover();
    assert(await page.evaluate(() => document.documentElement.dataset.theme === 'ember'), 'Pointing at a sky previews it');
    await page.keyboard.press('Escape');
    assert(await page.evaluate(() => document.documentElement.dataset.theme === 'sakura' && localStorage.getItem('flow_theme') === 'sakura'), 'Escape restores the chosen sky');
    await page.goto(origin + '/room.html');
    await visible('#join-modal');
    assert(await page.locator('#home-theme-picker .sky-picker-name').textContent() === 'Sakura' && await page.locator('#theme-picker .sky-picker-name').textContent() === 'Sakura', 'The atmosphere is kept, and the room picker agrees');
    await pickSky(page.locator('#home-theme-picker'), 'forest');
    await page.goto(origin + '/room.html');
    await visible('#join-modal');
    await page.getByRole('button', { name: 'Change name', exact: true }).click();
    await page.getByLabel('Your display name').fill('Alex R');
    await page.getByLabel('Your display name').press('Enter');
    await page.waitForFunction(() => document.getElementById('join-title').textContent === 'Hi, Alex R.');
    await page.locator('input[name="audience"][value="open"]').check();
    await page.getByRole('button', { name: 'Open a study group', exact: true }).click();
    await visible('#lobby-error');
    assert(await page.evaluate(() => window.__fixture.tables.rooms.length) === 0, 'An open group needs a topic before any room is made');
    await page.getByLabel('Topic for the board').fill('Past papers, timed');
    // The group's details sit on one line and open in a panel over the card, so Home never grows a scroll.
    const homeScroll = () => page.locator('#modal-overlay').evaluate(overlay => overlay.scrollHeight - overlay.clientHeight);
    const scrollBefore = await homeScroll();
    await page.getByText('Change', { exact: true }).click();
    assert(await homeScroll() === scrollBefore, 'Editing an open group\'s details must not make Home scroll');
    await page.getByLabel('Subject', { exact: true }).first().selectOption('exams');
    assert(await page.locator('#create-camera').inputValue() === 'optional' && await page.locator('#create-vibe').inputValue() === 'quiet', 'A group opened from home should default to optional cameras and quiet');
    await page.getByLabel('Cameras', { exact: true }).first().selectOption('on');
    await page.getByLabel('Talking', { exact: true }).first().selectOption('chatty');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    assert(await page.locator('#create-summary').innerText() === 'Exam prep · 4 seats · Cameras on · Chatty', 'The summary line should show the chosen details');
    await page.getByRole('button', { name: 'Open a study group', exact: true }).click();
    await page.waitForFunction(() => window.__fixture.tables.open_rooms.length === 1 && !document.getElementById('new-task-input').disabled);
    assert(await page.evaluate(() => { const row = window.__fixture.tables.open_rooms[0]; return row.topic === 'Past papers, timed' && row.subject === 'exams' && window.__fixture.tables.rooms.at(-1).is_locked === false; }), 'Opening a study group from home should create an unlocked room and list it');
    assert(await page.evaluate(() => { const row = window.__fixture.tables.open_rooms[0]; return row.camera === 'on' && row.vibe === 'chatty'; }), 'A group opened from home should carry the chosen camera and talking rules onto the board');
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await page.getByRole('button', { name: 'Step away', exact: true }).click();
    await visible('#join-modal');
    for (const width of [1440, 768, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(origin + '/room.html?board');
    // A group from the board hides your IP: calls go through the relay, and only relay candidates leave the browser.
    await page.route('**/api/turn-credentials', route => route.fulfill({ json: { iceServers: [{ urls: 'turn:relay.example.test:3478', username: 'u', credential: 'c' }] } }));
    await page.evaluate(() => {
        const Native = window.RTCPeerConnection;
        window.__rtcPolicies = [];
        window.RTCPeerConnection = class extends Native { constructor(config) { window.__rtcPolicies.push(config?.iceTransportPolicy); super({ iceServers: [] }); } };
    });
    await page.getByRole('button', { name: /^Take a seat in Organic chemistry/ }).click();
    await visible('#app');
    assert(await page.locator('#header-room-code').innerText() === 'FOCUS6', 'A seat taken from home should lead straight into that room');
    assert(await page.locator('#sound-volume').inputValue() === '65', 'The soundscape volume should be remembered between visits');
    await page.evaluate(() => window.__fixture.handlers['presence:join']({ key: 'zz-stranger', newPresences: [{ username: 'Stranger', isDummyMedia: true }] }));
    await page.waitForFunction(() => window.__rtcPolicies.length > 0);
    assert(await page.evaluate(() => window.__rtcPolicies.every(policy => policy === 'relay')), 'Calls in a group from the board should go through the relay');
    await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
    assert(await page.locator('#setting-hide-ip').isChecked(), 'The setting should show that the IP is hidden here');
    await page.locator('#setting-hide-ip').uncheck();
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await page.waitForFunction(() => window.__rtcPolicies.at(-1) === 'all', undefined, { timeout: 10000 });
    assert(await page.evaluate(() => localStorage.getItem('flow_hide_ip')) === '0', 'Turning it off is remembered, and calls reconnect directly');
    // With no relay available, hiding the IP fails closed: the call stays relay-only, and the person is told.
    await page.unroute('**/api/turn-credentials');
    await page.route('**/api/turn-credentials', route => route.fulfill({ status: 503, body: '' }));
    await page.evaluate(() => { localStorage.setItem('flow_hide_ip', '1'); });
    await page.getByRole('button', { name: 'Timer settings', exact: true }).click();
    await page.locator('#setting-hide-ip').check();
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await page.waitForFunction(() => window.__rtcPolicies.at(-1) === 'relay', undefined, { timeout: 10000 });
    await page.evaluate(() => localStorage.removeItem('flow_hide_ip'));
    await page.unroute('**/api/turn-credentials');
    await page.evaluate(() => window.__fixture.handlers['broadcast:bye']({ payload: { userId: 'zz-stranger' } }));
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await page.getByRole('button', { name: 'Leave room', exact: true }).click();
    await visible('#join-modal');

    // Browsing: search, subjects, plans, reports, and a seat that leads straight into the room.
    await page.goto(origin + '/groups.html?board');
    await page.locator('.group').first().waitFor();
    // An expired listing never shows, and your own is taken off the board.
    await page.evaluate(() => {
        const stale = new Date(Date.now() - 5 * 60000).toISOString();
        window.__fixture.tables.open_rooms.push({ id: 'stale-mine', host_id: 'test-user', host_name: 'Alex', topic: 'Left an hour ago', subject: 'other', camera: 'optional', vibe: 'quiet', seats: 4, seats_taken: 1, closed: false, timer_mode: 'focus', timer_ends_at: null, last_seen: stale });
        window.__fixture.tables.open_rooms.push({ id: 'stale-theirs', host_id: 'kai', host_name: 'Kai', topic: 'Gone quiet', subject: 'other', camera: 'optional', vibe: 'quiet', seats: 4, seats_taken: 1, closed: false, timer_mode: null, timer_ends_at: null, last_seen: stale });
    });
    await page.reload();
    await page.locator('.group').first().waitFor();
    assert(!(await page.locator('#board-list').innerText()).match(/Left an hour ago|Gone quiet/), 'Expired listings must not be shown');
    await page.waitForFunction(() => !window.__fixture.tables.open_rooms.some(row => row.id === 'stale-mine'));
    await page.screenshot({ path: 'output/playwright/groups-desktop.png', fullPage: true });
    assert(await page.locator('#board-list .group').count() === 3 && await page.locator('#planned-list .group').count() === 2, 'Open and planned groups are listed separately');
    assert((await page.locator('#board-list .group-status').first().innerText()).startsWith('Focusing, 14 min'), 'A card should say what the room is doing');
    assert(await page.getByRole('button', { name: 'Full', exact: true }).isDisabled(), 'A full group cannot be joined');
    await page.getByLabel('Search topics').fill('essay');
    assert(await page.locator('#board-list .group').count() === 1, 'Search should narrow the board');
    await page.getByLabel('Search topics').fill('');
    await page.getByRole('button', { name: 'Languages', exact: true }).click();
    assert(await page.locator('#board-list .group').count() === 0 && await page.locator('#planned-list .group').count() === 1, 'Subject chips filter both lists');
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await page.getByRole('button', { name: 'I’m in', exact: true }).first().click();
    await page.getByRole('button', { name: 'You’re in', exact: true }).waitFor();
    assert(await page.evaluate(() => window.__fixture.tables.planned_groups[0].going) === 4, 'Saying you are in should count');
    await page.getByRole('button', { name: 'Report', exact: true }).first().click();
    assert(await page.evaluate(() => window.__fixture.tables.reports.length) === 0, 'One click must not file a report');
    await page.getByRole('button', { name: 'Report this listing?', exact: true }).click();
    await page.waitForFunction(() => window.__fixture.tables.reports.length === 1);
    await page.getByLabel('What are you studying?').fill('Thermodynamics problem sheet');
    await page.getByLabel('Later').check();
    await page.getByRole('button', { name: 'Put it on the board', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor();
    assert(await page.evaluate(() => { const plan = window.__fixture.tables.planned_groups.at(-1); return plan.host_id === 'test-user' && plan.host_name === 'Alex' && new Date(plan.starts_at) > new Date(); }), 'A planned group should be saved with a future start');
    assert(await page.getByRole('button', { name: 'Start now', exact: true }).isDisabled(), 'A plan cannot be started long before its time');
    assert(await page.locator('.group b, .group img').count() === 0, 'Group topics must stay inert');
    // With nothing open, what's coming up moves to the top; it goes back once a group opens.
    const boardWith = async open => {
        await page.evaluate(rows => { window.__open ??= window.__fixture.tables.open_rooms; window.__fixture.tables.open_rooms = rows ? window.__open : []; window.__fixture.board['broadcast:changed'](); }, open);
        await page.waitForFunction(rows => document.querySelector('.board section h2').id === (rows ? 'open-heading' : 'planned-heading'), open);
    };
    await boardWith(false);
    await page.screenshot({ path: 'output/playwright/groups-planned-first.png' });
    await boardWith(true);
    await page.getByRole('button', { name: 'Find me a seat', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/room.html' && url.searchParams.get('room') === 'FOCUS6');
    await visible('#app');
    // With "Ready to join?" turned off, a link alone never puts someone in a room: it fills in the code and waits for a click.
    await page.goto(origin + '/room.html?room=FOCUS6&join=1');
    await visible('#join-modal');
    assert(await page.locator('#app').isHidden() && await page.locator('#room-code-input').inputValue() === 'FOCUS6', 'Without the preview, a URL must not auto-join a room');
    // With it on (the default), the link goes straight to the room's preview; Back leaves you on the invite.
    await page.evaluate(() => localStorage.setItem('flow_preview', '1'));
    await page.goto(origin + '/room.html?room=FOCUS6');
    await visible('#preview-modal');
    assert(await page.evaluate(() => !window.__fixture.calls.some(call => call.name === 'join_room')), 'Opening an invite link must not join the room before Join now');
    assert(await page.locator('#app').isHidden() && await page.locator('#preview-room').innerText() === 'FOCUS6', 'An invite link opens its room\u2019s preview');
    await page.locator('#preview-back').click();
    await visible('#join-modal');
    assert(await page.locator('#join-heading').innerText() === 'You\u2019re invited', 'Back from the preview shows the invite');
    await page.locator('#preview-modal.hidden').waitFor({ state: 'attached' });
    await page.goto(origin + '/room.html?room=FOCUS6');
    await visible('#preview-modal');
    await page.waitForFunction(() => !document.getElementById('preview-join').disabled);
    await page.locator('#preview-join').click();
    await visible('#app');
    // A room that ended in the last 15 minutes says so, and when; any other dead link opens a plain Home
    // with the code filled in (it may be a PIN room). Neither offers the preview or tries to join.
    for (const [status, heading, code] of [['ended:3', 'This room has ended', ''], ['unknown', 'Join with a code', 'FOCUS6']]) {
        await page.evaluate(value => localStorage.setItem('fixture-link-status', value), status);
        await page.goto(origin + '/room.html?room=FOCUS6');
        await visible('#join-modal');
        const hint = await page.locator('#join-hint').innerText();
        assert(await page.locator('#join-heading').innerText() === heading && (status === 'unknown' ? !hint.includes('FOCUS6') : hint.includes('3 minutes ago')), 'An old link: ' + status);
        assert(await page.locator('#preview-modal').isHidden() && await page.locator('#room-code-input').inputValue() === code && new URL(page.url()).search === '', 'A dead link is not offered as an invite');
        assert(await page.evaluate(() => !window.__fixture.calls.some(call => call.name === 'join_room')), 'A dead link never tries to join');
    }
    await page.evaluate(() => localStorage.removeItem('fixture-link-status'));
    await page.evaluate(() => localStorage.setItem('flow_preview', '0'));
    // Signed out, the board is readable but nothing on it can be used.
    await page.evaluate(() => { localStorage.removeItem('flow_signed_in'); localStorage.removeItem('fixture-session'); });
    await page.goto(origin + '/groups.html?board');
    await page.locator('.group').first().waitFor();
    assert(await page.getByRole('link', { name: 'Log in to join', exact: true }).count() === 5 && await page.locator('#host-form').isHidden() && await page.getByRole('button', { name: 'Report', exact: true }).count() === 0, 'Visitors can read the board but not act on it');
    await page.goto(origin + '/');
    await page.evaluate(() => { localStorage.setItem('flow_signed_in', '1'); localStorage.setItem('fixture-session', '1'); });
    await page.goto(origin + '/docs.html');
    for (const width of [1440, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await fitsViewport(); }
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.evaluate(() => { localStorage.removeItem('flow_signed_in'); localStorage.removeItem('fixture-session'); });
    await page.goto(origin + '/login.html');
    await page.screenshot({ path: 'output/playwright/after-login-mobile.png', fullPage: true });

    // New accounts are made in setup: the login page's "Create an account" goes there, keeping an invite.
    await page.goto(origin + '/login.html?room=FOCUS6');
    await page.getByRole('link', { name: 'Create an account', exact: true }).click();
    await page.waitForURL(origin + '/start.html?room=FOCUS6');
    // GitHub and Google, when switched on in supabase.config.json (oauthProviders): the provider is asked to send the browser
    // back to login, keeping only the invite. Until a project enables them, no buttons are shown at all.
    if (await page.locator('[data-provider]').count()) {
        await page.goto(origin + '/login.html?room=FOCUS6&utm=x');
        assert(await page.getByRole('button', { name: 'Continue with GitHub', exact: true }).isVisible() && await page.getByRole('button', { name: 'Continue with Google', exact: true }).isVisible(), 'Social sign-in is offered');
        await page.getByRole('button', { name: 'Continue with GitHub', exact: true }).click();
        const oauth = await page.evaluate(() => window.__fixture.calls.find(call => call.action === 'oauth'));
        assert(oauth?.provider === 'github' && oauth.redirectTo === origin + '/login.html?room=FOCUS6', 'GitHub returns to login with the invite and nothing else');
        await page.evaluate(() => { window.__fixture.oauthError = true; });
        await page.getByRole('button', { name: 'Continue with Google', exact: true }).click();
        await page.waitForFunction(() => document.getElementById('error-message').textContent.includes('isn’t available right now'));
        // Back from the provider, signed in: the name typed in setup is saved, and the invite leads to its room.
        await page.evaluate(() => { localStorage.setItem('fixture-session', '1'); localStorage.setItem('flow_pending_name', 'Robin'); });
        await page.goto(origin + '/login.html?room=FOCUS6&code=from-provider');
        await page.waitForURL(origin + '/room.html?room=FOCUS6');
        assert(await page.evaluate(() => localStorage.getItem('flow_named') === '1' && localStorage.getItem('flow_pending_name') === null && localStorage.getItem('flow_signed_in') !== null), 'Signing in with a provider finishes setup');
    }
    await page.evaluate(() => { localStorage.removeItem('flow_signed_in'); localStorage.removeItem('fixture-session'); });
    await page.goto(origin + '/login.html?room=FOCUS6');
    await page.getByLabel('Email address').fill('alex@example.com');
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.waitForURL(origin + '/room.html?room=FOCUS6');
    await visible('#join-modal');
    // Arriving from an invite: Home says so, and joining is the main action.
    assert(await page.locator('#join-heading').innerText() === 'You’re invited' && (await page.locator('#join-hint').innerText()).includes('FOCUS6'), 'Home should say you were invited');
    assert(await page.locator('#join-btn').evaluate(button => button.classList.contains('btn-primary')) && !(await page.locator('#host-btn').evaluate(button => button.classList.contains('btn-primary'))), 'Join should be the main button when invited');
    assert(await page.locator('#app').isHidden(), 'An invite still waits for Join');
    // Signed in, every page calls the after-login screen Home.
    for (const path of ['/', '/groups.html', '/docs.html']) {
        await page.goto(origin + path);
        assert(await page.getByRole('link', { name: 'Home', exact: true }).first().getAttribute('href') === '/room.html', path + ' should link to Home');
    }
    // A missing or unusable stored volume falls back to the default.
    for (const stored of ['loud', '150', '-5', '', null]) {
        await page.evaluate(value => value === null ? localStorage.removeItem('flow_sound_volume') : localStorage.setItem('flow_sound_volume', value), stored);
        await page.goto(origin + '/room.html');
        await visible('#join-modal');
        assert(await page.locator('#sound-volume').inputValue() === '40', 'A stored volume of ' + JSON.stringify(stored) + ' should fall back to the default');
    }
    // Flow keeps no copy of the account: nothing it stores holds the email or id.
    assert(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'fixture-session').every(key => !/alex@example\.com|test-user/.test(localStorage.getItem(key)))), 'The account must not be copied into browser storage');
    await page.getByRole('button', { name: 'Log out', exact: true }).click();
    await page.waitForURL(origin + '/login.html');
    assert(await page.evaluate(() => localStorage.getItem('flow_signed_in')) === null, 'Logout must clear the signed-in flag');
    assert(await page.evaluate(() => localStorage.getItem('fixture-signout-scope')) === 'local', 'Logging out signs out this browser only, not the account\'s other tabs and devices');
    // A flag without a session (or an old stored copy of the account) is not a sign-in.
    await page.evaluate(() => { localStorage.setItem('flow_signed_in', '1'); localStorage.setItem('flow_user', '{"id":"test-user","email":"alex@example.com"}'); });
    await page.goto(origin + '/room.html');
    await page.waitForURL(origin + '/login.html');
    assert(await page.evaluate(() => localStorage.getItem('flow_user') === null && localStorage.getItem('flow_signed_in') === null), 'A stale flag and an old copy of the account are cleared');
    assert(failures.length === 0, 'Uncaught browser errors: ' + failures.join('; '));
    return { passed: true, engine, skipped, taskRows: 500, reconciliations: 5, taskRenderMs: taskTiming, incomingMessages: 1000, retainedMessages: 300, simulatedParticipants: 16, localWebRTC: rtcResult, cleanup, browserErrors: failures };

}
