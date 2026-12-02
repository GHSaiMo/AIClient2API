import { extractChatGPTSessionCookies } from '../src/providers/chatgpt/chatgpt-cookie-extractor.js';

function parseArgs(argv) {
    const args = {
        browser: 'ego',
        profile: 'Profile 4',
    };
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--browser' && argv[i + 1]) {
            args.browser = argv[++i].trim();
        } else if (arg.startsWith('--browser=')) {
            args.browser = arg.slice(10).trim();
        } else if (arg === '--profile' && argv[i + 1]) {
            args.profile = argv[++i].trim();
        } else if (arg.startsWith('--profile=')) {
            args.profile = arg.slice(10).trim();
        }
    }
    return args;
}

async function main() {
    if (process.platform !== 'darwin') {
        console.log(JSON.stringify({
            ok: false,
            error: 'ChatGPT cookie extraction requires macOS',
        }));
        return;
    }

    const { browser, profile } = parseArgs(process.argv);
    const extracted = extractChatGPTSessionCookies({
        preferredBrowser: browser,
        preferredProfile: profile,
    });

    if (!extracted?.cookieHeader) {
        console.log(JSON.stringify({
            ok: false,
            error: `No ChatGPT session cookie found (${browser}/${profile})`,
        }));
        return;
    }

    console.log(JSON.stringify({
        ok: true,
        browser: extracted.browser,
        profile: extracted.profile,
        source: extracted.source,
        cookie_header: extracted.cookieHeader,
        cookie_count: Object.keys(extracted.cookieMap || {}).length,
    }));
}

main().catch((err) => {
    console.log(JSON.stringify({
        ok: false,
        error: err?.message || String(err),
    }));
    process.exit(1);
});
