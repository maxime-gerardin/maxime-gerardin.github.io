const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

// --- À CONFIGURER ---
const ARTSTATION_USERNAME = "maximegerardin";
// Projets gardés dans la sortie s'ils ont l'un OU l'autre de ces tags.
// Le champ "client" n'est cherché dans la description QUE pour les projets
// "pro" ; les projets "side" auront toujours client: null.
const TAG_SIDE = "side";
const TAG_PRO = "pro";

const OUTPUT_PATH = path.join(__dirname, "data", "artstation-projects.json");
const CACHE_PATH = path.join(__dirname, "data", "artstation-cache.json");
// ---------------------

const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const MP4_REGEX = /https:\/\/cdn[a-z]*\.artstation\.com\/p\/video_sources\/[^"'\s<>\\]+\.mp4/i;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Navigateur persistant ---
// Toute la logique 403 vient du fait que Cloudflare ne se fie pas qu'aux
// cookies : il fingerprint aussi la couche TLS/HTTP2 du client. Le fetch()
// natif de Node a une signature différente de Chromium, donc même avec les
// bons cookies copiés, les requêtes Node se font recaler.
// Solution : on garde le navigateur ouvert et on fait TOUTES les requêtes
// JSON via page.evaluate(fetch(...)), donc avec la vraie stack réseau de
// Chromium (cookies gérés automatiquement, bon Referer/Origin, bon TLS).
let browser, context, page;

// Visite la home ArtStation sans attendre "networkidle" (qui n'arrive jamais
// sur ce site). On attend juste le DOM, puis une marge pour laisser un éventuel
// challenge Cloudflare se résoudre. Un timeout de navigation n'est pas fatal :
// les cookies sont souvent déjà posés, on continue.
async function visitHome(extraWaitMs = 5000) {
    try {
        await page.goto("https://www.artstation.com/", {
            waitUntil: "domcontentloaded",
            timeout: 60000,
        });
    } catch (err) {
        console.warn("  ⚠ Navigation vers la home lente/échouée :", err.message.split("\n")[0]);
    }
    await page.waitForTimeout(extraWaitMs);
}

async function initBrowser() {
    console.log("Lancement de Chromium headless pour passer la protection Cloudflare...");
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
        userAgent: USER_AGENT,
        locale: "fr-FR",
        extraHTTPHeaders: {
            "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
        },
    });
    page = await context.newPage();

    await visitHome(5000);

    console.log("Session navigateur prête.");
}

async function closeBrowser() {
    if (browser) await browser.close();
}

// Exécute un fetch JSON depuis l'intérieur de la page (même fingerprint que
// le navigateur qui a résolu le challenge Cloudflare).
async function browserFetchJson(url) {
    return await page.evaluate(async (targetUrl) => {
        try {
            const res = await fetch(targetUrl, {
                headers: { "Accept": "application/json, text/plain, */*" },
                credentials: "include",
            });
            let json = null;
            try {
                json = await res.json();
            } catch (e) {
                /* pas du JSON valide */
            }
            return { ok: res.ok, status: res.status, json };
        } catch (err) {
            return { ok: false, status: 0, error: String(err) };
        }
    }, url);
}

async function fetchWithRetry(url, retries = 5, baseDelay = 2000) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        const result = await browserFetchJson(url);

        if (result.status !== 403 && result.status !== 429 && result.status !== 0) {
            return result;
        }

        if (attempt === retries) {
            return result;
        }

        const delay = baseDelay * Math.pow(2, attempt);
        console.warn(
            `  ⏳ ${result.status} sur ${url} — retry dans ${delay}ms (essai ${attempt + 1}/${retries})`
        );
        await sleep(delay);

        // Si on se prend un 403, on re-visite la home pour rafraîchir la
        // session / relancer un éventuel challenge Cloudflare.
        if (result.status === 403) {
            await visitHome(2000);
        }
    }
}

// Récupère du texte (HTML) depuis le contexte de la page, comme browserFetchJson
async function browserFetchText(url) {
    return await page.evaluate(async (targetUrl) => {
        try {
            const res = await fetch(targetUrl, { credentials: "include" });
            return { ok: res.ok, status: res.status, text: await res.text() };
        } catch (err) {
            return { ok: false, status: 0, error: String(err) };
        }
    }, url);
}

async function fetchArtstationVideoClip(embedHtml) {
    const m = embedHtml?.match(/src=['"]([^'"]+video_clips\/[^'"]+embed\.html[^'"]*)['"]/i);
    if (!m) {
        console.warn("  ⚠ video_clip : src de l'iframe introuvable");
        return null;
    }
    const embedUrl = m[1].replace(/&amp;/g, "&");

    // 1) Rapide : fetch de la page d'embed depuis le navigateur
    const res = await browserFetchText(embedUrl);
    if (res.ok) {
        const mm = res.text.match(MP4_REGEX);
        if (mm) return mm[0];
        console.warn("  ⚠ video_clip : page d'embed OK mais aucune URL mp4 dedans");
    } else {
        console.warn(`  ⚠ video_clip : embed HTTP ${res.status}, essai via navigation`);
    }

    // 2) Secours : ouvrir la page d'embed comme le ferait un iframe
    const embedPage = await context.newPage();
    try {
        await embedPage.goto(embedUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
            referer: "https://www.artstation.com/",
        });
        const mm = (await embedPage.content()).match(MP4_REGEX);
        if (mm) return mm[0];
        console.warn("  ⚠ video_clip : aucune URL mp4 via la navigation non plus");
        return null;
    } catch (err) {
        console.warn("  ⚠ video_clip :", err.message.split("\n")[0]);
        return null;
    } finally {
        await embedPage.close();
    }
}

function loadExistingData() {
    try {
        const raw = fs.readFileSync(OUTPUT_PATH, "utf-8");
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return new Map();
        return new Map(parsed.map(p => [p.hashId, p]));
    } catch (err) {
        // Pas de fichier existant, ou fichier invalide : on repart de zéro
        return new Map();
    }
}

function loadCache() {
    try {
        const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
        return {};
    }
}

// "Version" d'un projet d'après la liste : sert à savoir s'il a changé.
// Si aucun champ de date n'est présent, on renvoie null => on refait toujours
// l'appel de détail (comportement sûr).
function projectVersion(summary) {
    return summary.updated_at ?? summary.published_at ?? null;
}

async function fetchAllProjectSummaries(username) {
    let pageNum = 1;
    let allProjects = [];

    while (true) {
        const result = await fetchWithRetry(
            `https://www.artstation.com/users/${username}/projects.json?page=${pageNum}`
        );
        if (!result?.ok) {
            console.warn("Erreur récupération liste projets, page", pageNum, result?.status);
            // Échec réseau/Cloudflare, PAS "plus de projets" : on le signale
            // pour ne pas écraser le fichier existant avec une liste vide.
            return { projects: allProjects, failed: true };
        }
        const projects = result.json?.data ?? [];
        if (projects.length === 0) break;

        allProjects = allProjects.concat(projects);
        pageNum++;
        await sleep(800 + Math.random() * 700); // délai variable, moins robotique
    }

    return { projects: allProjects, failed: false };
}

// Convertit le HTML de la description en texte brut (1 ligne par bloc).
function htmlToText(html) {
    if (!html) return "";
    return html
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
}

// Cherche "client :" (insensible à la casse et aux espaces) dans la description
// et renvoie ce qui suit, jusqu'à la fin de la ligne. null si absent.
function extractClient(description) {
    const text = htmlToText(description);
    const match = text.match(/\bclient\s*:\s*([^\n\r]+)/i);
    if (!match) return null;
    const value = match[1].replace(/\s+/g, " ").trim();
    return value || null;
}

// Retire du HTML de la description le(s) segment(s) qui ne contiennent QUE
// la mention "client : ...", en travaillant bloc par bloc (<br>, </p>,
// </div>, </li>, </h1-6>). Un segment qui contient d'autres infos en plus de
// "client :" est laissé tel quel (on ne veut pas perdre du contenu utile).
function removeClientFromDescription(html) {
    if (!html) return html;
    const parts = html.split(/(<br\s*\/?>|<\/(?:p|div|li|h[1-6])>)/gi);
    const kept = [];
    for (let i = 0; i < parts.length; i += 2) {
        const content = parts[i] ?? "";
        const delim = parts[i + 1] ?? "";
        const plain = htmlToText(content).trim();
        const isClientOnly = /^client\s*:\s*.+$/i.test(plain);
        if (isClientOnly) continue; // on saute le segment ET son délimiteur
        kept.push(content, delim);
    }
    return kept.join("");
}

// Extrait l'attribut title de l'<iframe> d'un player_embedded.
function extractIframeTitle(embedHtml) {
    if (!embedHtml) return null;
    const iframe = embedHtml.match(/<iframe\b[^>]*>/i);
    if (!iframe) return null;
    const m = iframe[0].match(/\stitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const raw = m?.[1] ?? m?.[2];
    if (!raw) return null;
    // htmlToText décode aussi les entités (&amp;, &quot;, etc.)
    return htmlToText(raw).replace(/\s+/g, " ").trim() || null;
}

// Titre de l'asset : son title s'il existe, sinon le title de l'iframe.
function getAssetTitle(asset) {
    return asset.title?.trim() || extractIframeTitle(asset.player_embedded) || null;
}

function extractYoutubeLink(asset) {
    const embedHtml = asset.player_embedded;
    if (!embedHtml) return null;
    const match = embedHtml.match(
        /src=["']https?:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{11})/i
    );
    if (!match) return null;
    const linkText = getAssetTitle(asset) ?? "Watch on Youtube";
    return { text: linkText, url: `https://www.youtube.com/watch?v=${match[1]}` };
}

async function fetchProjectDetails(summary, previous) {
    const hashId = summary.hash_id;
    const result = await fetchWithRetry(`https://www.artstation.com/projects/${hashId}.json`);
    if (!result?.ok) throw new Error(`Projet ${hashId} introuvable (${result?.status})`);
    const data = result.json;

    // Anciennes vidéos valides du projet (url non nulle)
    const prevVideos = (previous?.assets ?? []).filter(a => a.type === "video" && a.url);
    const prevVideoById = new Map(prevVideos.filter(a => a.assetId).map(a => [a.assetId, a]));
    const prevVideosByPosition = (previous?.assets ?? []).filter(a => a.type === "video");
    let videoIndex = 0;

    const simplifiedAssets = [];
    const links = [];

    for (const asset of data.assets ?? []) {
        if (asset.asset_type === "image") {
            simplifiedAssets.push({
                assetId: asset.id,
                type: asset.asset_type,
                url: asset.image_url,
                description: asset.title || null,
            });
            continue;
        }

        if (!asset.has_embedded_player) continue;

        const assetTitle = getAssetTitle(asset);

        if (asset.asset_type === "video_clip") {
            const index = videoIndex++;
            let videoUrl = await fetchArtstationVideoClip(asset.player_embedded);

            if (!videoUrl) {
                // Fallback 1 : même asset (par id)
                let old = prevVideoById.get(asset.id);

                // Fallback 2 : même position ET même description
                if (!old) {
                    const candidate = prevVideosByPosition[index];
                    if (candidate?.url && (candidate.description ?? null) === (assetTitle || null)) {
                        old = candidate;
                    }
                }

                if (old) {
                    console.warn(`  ↩ vidéo ${asset.id} : ancienne URL conservée`);
                    videoUrl = old.url;
                }
            }

            if (!videoUrl) {
                throw new Error(`URL vidéo introuvable pour l'asset ${asset.id}`);
            }

            simplifiedAssets.push({
                assetId: asset.id,
                type: "video",
                url: videoUrl,
                description: assetTitle || null,
            });
            continue;
        }

        if (asset.asset_type === "video") {
            const link = extractYoutubeLink(asset);
            if (link && !links.some(l => l.url === link.url)) {
                links.push(link);
            }
        }
    }

    const tags = data.tags ?? [];
    const isPro = tags.includes(TAG_PRO);

    return {
        id: data.id,
        hashId: data.hash_id,
        name: data.title,
        description: isPro ? removeClientFromDescription(data.description) : data.description,
        client: isPro ? extractClient(data.description) : null,
        tags,
        coverUrl: summary.cover.small_square_url,
        publishedAt: data.published_at,
        url: `https://www.artstation.com/artwork/${data.hash_id}`,
        assets: simplifiedAssets,
        links,
        software: (data.software_items ?? []).map(s => ({
            name: s.name,
            iconUrl: s.icon_url,
        })),
    };
}

async function main() {
    await initBrowser();

    try {
        const existingByHashId = loadExistingData();
        const oldCache = loadCache();
        const newCache = {};

        console.log(`Récupération des projets de "${ARTSTATION_USERNAME}"...`);
        const { projects: summaries, failed: listFailed } = await fetchAllProjectSummaries(
            ARTSTATION_USERNAME
        );
        console.log(`${summaries.length} projets trouvés au total.`);

        if (listFailed) {
            console.error(
                "Liste des projets incomplète ou inaccessible (erreur réseau/Cloudflare). " +
                "Fichiers existants conservés tels quels, rien n'est écrasé."
            );
            return;
        }

        const selected = [];
        let anyDetailError = false;
        let fetchedCount = 0;
        let reusedCount = 0;

        for (const summary of summaries) {
            const hashId = summary.hash_id;
            const version = projectVersion(summary);
            const cached = oldCache[hashId];
            const previous = existingByHashId.get(hashId);

            // Projet inchangé depuis le dernier run : pas d'appel de détail.
            const unchanged = cached && version !== null && cached.version === version;
            if (unchanged && !cached.hasTag) {
                newCache[hashId] = cached;
                reusedCount++;
                continue;
            }
            if (
                unchanged &&
                cached.hasTag &&
                previous &&
                "client" in previous &&
                !extractClient(previous.description)
            ) {
                newCache[hashId] = cached;
                selected.push(previous);
                reusedCount++;
                continue;
            }

            try {
                const details = await fetchProjectDetails(summary, previous);
                fetchedCount++;
                const isPro = details.tags.includes(TAG_PRO);
                const hasTag = details.tags.includes(TAG_SIDE) || isPro;
                newCache[hashId] = { version, hasTag, isPro };
                if (hasTag) {
                    console.log(`  ✓ Sélectionné: ${details.name}`);
                    selected.push(details);
                }
            } catch (err) {
                anyDetailError = true;
                console.warn(`  ✗ Erreur sur ${hashId}:`, err.message);
                // On garde l'ancien cache et l'ancienne version du projet.
                if (cached) newCache[hashId] = cached;
                if (previous) {
                    console.warn(`    → réutilisation des données précédentes pour ${previous.name}`);
                    selected.push(previous);
                }
            }
            await sleep(800 + Math.random() * 700);
        }

        console.log(`Appels de détail : ${fetchedCount} — projets réutilisés depuis le cache : ${reusedCount}`);

        // Garde-fou : jamais d'écrasement par un résultat vide si on avait des données.
        if (selected.length === 0 && existingByHashId.size > 0) {
            console.error(
                "Aucun projet valide récupéré cette fois-ci. Fichiers existants conservés tels quels."
            );
            return;
        }

        fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
        fs.writeFileSync(OUTPUT_PATH, JSON.stringify(selected, null, 2), "utf-8");
        fs.writeFileSync(CACHE_PATH, JSON.stringify(newCache, null, 2), "utf-8");

        const status = anyDetailError ? " (résultat partiel, voir avertissements ci-dessus)" : "";
        console.log(
            `\n${selected.length} projets tagués "${TAG_SIDE}"/"${TAG_PRO}" écrits dans ${OUTPUT_PATH}${status}`
        );
    } finally {
        await closeBrowser();
    }
}

main().catch(err => {
    console.error("Échec du script:", err);
    process.exit(1);
});