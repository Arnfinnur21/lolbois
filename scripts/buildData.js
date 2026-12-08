// scripts/buildData.js
// Fetches every roster match in each season (cached + de-duplicated) and writes data/site.json.
//   npm run gen-data              fetch new matches, then aggregate
//   npm run gen-data -- --offline aggregate from the cache only (no Riot API calls)
//   npm run gen-data -- --only="Nubblys,Uncle"  only list new matches for these players (others use the cache)
import fs from "fs";
import path from "path";
import "dotenv/config";

import {
	getPUUIDFromRiotID,
	getSummonerByPuuid,
	getAllMatchIds,
	getMatchDetails,
} from "../lib/riot.js";
import {
	loadMatches,
	appendMatch,
	rewriteMatches,
	trimMatch,
	readCacheJson,
	writeCacheJson,
	CACHE_VERSION,
} from "../lib/matchCache.js";
import { getLatestVersion, getChampions, getItems, getChampionSkins } from "../lib/ddragon.js";
import { aggregate } from "../lib/aggregate.js";
import { MODES, SEASONS, MIN_GAMES, MIN_DUO_GAMES } from "../lib/modes.js";

const OFFLINE = process.argv.includes("--offline");
const ONLY = process.argv
	.find((arg) => arg.startsWith("--only="))
	?.slice("--only=".length)
	.split(",")
	.map((name) => name.trim().toLowerCase());
const CONCURRENCY = 4;
const ID_OVERLAP_SECS = 2 * 24 * 60 * 60; // re-list a little before the last run to be safe

// [{ year, start, end }], oldest first; end is the next season's start (null for the current one)
const seasonList = Object.entries(SEASONS).map(([year, { start }], i, all) => ({
	year,
	start,
	end: all[i + 1]?.[1].start ?? null,
}));
const toSecs = (date) => Math.floor(new Date(date).getTime() / 1000);
const allQueues = [...new Set(Object.values(MODES).flatMap((m) => m.queues))];
const fmtMins = (ms) => `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;

async function resolveRoster() {
	const roster = JSON.parse(fs.readFileSync(path.resolve("data/players.json"), "utf-8"));
	const accounts = readCacheJson("accounts.json", {});
	const players = [];
	const failed = [];

	for (const { gameName, tagLine, retired } of roster) {
		const riotId = `${gameName}#${tagLine}`;
		try {
			if (!OFFLINE) {
				// PUUIDs are encrypted per API app, so a new key means new PUUIDs. Always
				// re-resolve, and keep the old ones as aliases so cached matches still count.
				const prev = accounts[riotId];
				const puuid = await getPUUIDFromRiotID(gameName, tagLine);
				const aliases = new Set(prev?.aliases ?? []);
				if (prev?.puuid && prev.puuid !== puuid) aliases.add(prev.puuid);
				aliases.delete(puuid);
				const summ = await getSummonerByPuuid(puuid);
				accounts[riotId] = {
					puuid,
					aliases: [...aliases],
					iconId: summ.profileIconId,
					level: summ.summonerLevel,
				};
			}
			if (!accounts[riotId]) throw new Error("not in cache, run without --offline first");
			players.push({ name: gameName, tag: tagLine, riotId, ...accounts[riotId], ...(retired && { retired }) });
		} catch (err) {
			console.error(`❌ ${riotId}: ${err.message}`);
			failed.push(riotId);
		}
	}

	writeCacheJson("accounts.json", accounts);
	if (failed.length) {
		throw new Error(`Couldn't resolve ${failed.join(", ")}. data/site.json was left untouched.`);
	}
	return players;
}

// Maps every PUUID a roster player has had (one per API app) to their current one
function normalisePuuids(matches, players) {
	const current = new Map();
	for (const p of players) {
		current.set(p.puuid, p.puuid);
		for (const alias of p.aliases ?? []) current.set(alias, p.puuid);
	}
	return matches.map((m) => ({
		...m,
		participants: m.participants.map((part) =>
			current.has(part.puuid) ? { ...part, puuid: current.get(part.puuid) } : part
		),
	}));
}

async function collectMatchIds(players) {
	const idCache = readCacheJson("ids.json", {});
	const ids = new Set();

	for (const player of players) {
		const listNew = !OFFLINE && (!ONLY || ONLY.includes(player.name.toLowerCase()));
		const counts = Object.fromEntries(seasonList.map((season) => [season.year, 0]));
		for (const queue of allQueues) {
			// Older caches had one season per key, by Riot ID or (before that) by PUUID
			const legacyKeys = [player.riotId, player.puuid, ...(player.aliases ?? [])].map((key) => `${key}:${queue}`);
			const legacy = legacyKeys.map((key) => idCache[key]).filter(Boolean);
			legacyKeys.forEach((key) => delete idCache[key]);

			for (const season of seasonList) {
				// Keyed by Riot ID, since PUUIDs change with the API key
				const cacheKey = `${season.year}:${player.riotId}:${queue}`;
				let entry = idCache[cacheKey] ?? legacy.find((e) => e.seasonStart === season.start);
				if (entry?.seasonStart !== season.start) entry = { seasonStart: season.start, ids: [] };

				// A finished season only needs listing once after it ends
				const finished = season.end && entry.fetchedAt >= toSecs(season.end);
				if (listNew && !finished) {
					const startSecs = toSecs(season.start);
					const since = entry.fetchedAt ? Math.max(startSecs, entry.fetchedAt - ID_OVERLAP_SECS) : startSecs;
					const fetchedAt = Math.floor(Date.now() / 1000);
					const until = season.end ? toSecs(season.end) : undefined;
					const fresh = await getAllMatchIds(player.puuid, queue, since, until);
					entry = { ...entry, fetchedAt, ids: [...new Set([...fresh, ...entry.ids])] };
				}
				idCache[cacheKey] = entry;
				counts[season.year] += entry.ids.length;
				entry.ids.forEach((id) => ids.add(id));
			}
		}
		const summary = Object.entries(counts).map(([year, n]) => `${n} in ${year}`).join(", ");
		console.log(`📋 ${player.name}: ${summary}`);
	}

	writeCacheJson("ids.json", idCache);
	return ids;
}

async function fetchMissing(ids, cached) {
	// Matches cached by an older trimMatch lack fields newer stats need, so refetch them
	const missing = [...ids].filter((id) => (cached.get(id)?.v ?? 1) < CACHE_VERSION);
	console.log(`\n🔎 ${ids.size} unique games, ${ids.size - missing.length} cached, ${missing.length} to fetch`);
	if (!missing.length) return;

	const started = Date.now();
	let done = 0;
	let next = 0;
	let fatal = null;

	async function worker() {
		while (next < missing.length && !fatal) {
			const id = missing[next++];
			try {
				const trimmed = trimMatch(await getMatchDetails(id));
				appendMatch(trimmed);
				cached.set(id, trimmed);
			} catch (err) {
				if (err.status === 401 || err.status === 403) fatal = err;
				else console.error(`⚠️  ${id}: ${err.message}`);
			}
			done++;
			if (done % 10 === 0 || done === missing.length) {
				const eta = ((Date.now() - started) / done) * (missing.length - done);
				console.log(`⬇️  ${done}/${missing.length}  ETA ${fmtMins(eta)}`);
			}
		}
	}

	await Promise.all(Array.from({ length: CONCURRENCY }, worker));
	if (fatal) {
		throw new Error(
			`Riot rejected the API key (${fatal.status}). Dev keys expire every 24h, so grab a new one. ` +
				`Everything fetched so far is cached.`
		);
	}
}

async function loadDDragon() {
	try {
		const version = await getLatestVersion();
		const ddragon = { version, champions: await getChampions(version), items: await getItems(version) };
		writeCacheJson("ddragon.json", ddragon);
		return ddragon;
	} catch (err) {
		const cached = readCacheJson("ddragon.json", null);
		if (!cached) throw err;
		console.warn(`⚠️  DDragon unreachable, using cached ${cached.version}`);
		return cached;
	}
}

// A champion's skin list, from DDragon or the cache when offline
async function championSkins(version, champId) {
	const cache = readCacheJson("skins.json", {});
	const key = `${version}:${champId}`;
	try {
		cache[key] = await getChampionSkins(version, champId);
		writeCacheJson("skins.json", cache);
	} catch (err) {
		if (!cache[key]) throw err;
	}
	return cache[key];
}

// data/portraits.json -> { puuid: { id, name, skins: [skin numbers] } }
async function resolvePortraits(players, ddragon) {
	const file = path.resolve("data/portraits.json");
	if (!fs.existsSync(file)) return {};
	const config = JSON.parse(fs.readFileSync(file, "utf-8"));
	const champions = Object.values(ddragon.champions);
	const out = {};

	for (const player of players) {
		const entry = config[player.name] ?? config[player.riotId];
		if (!entry) continue;
		const wantedChamp = String(entry.champion).toLowerCase();
		const champ = champions.find((c) => c.id.toLowerCase() === wantedChamp || c.name.toLowerCase() === wantedChamp);
		if (!champ) {
			console.warn(`⚠️  portraits.json: no champion called "${entry.champion}" (${player.name})`);
			continue;
		}
		const skins = await championSkins(ddragon.version, champ.id);
		// A skin is a name, or { name, zoom, focus: [x%, y%] of the splash } to frame it closer
		const picked = (entry.skins?.length ? entry.skins : ["default"]).flatMap((wanted) => {
			const { name, zoom, focus } = typeof wanted === "string" ? { name: wanted } : wanted;
			const skin = skins.find((s) => s.name.toLowerCase() === String(name).toLowerCase());
			if (!skin) console.warn(`⚠️  portraits.json: ${champ.name} has no skin "${name}" (${player.name})`);
			return skin ? [{ num: skin.num, ...(zoom && { zoom }), ...(focus && { focus }) }] : [];
		});
		out[player.puuid] = { id: champ.id, name: champ.name, skins: picked.length ? picked : [{ num: 0 }] };
	}
	return out;
}

async function main() {
	const started = Date.now();
	const players = await resolveRoster();
	const ids = await collectMatchIds(players);
	const cached = loadMatches();
	if (!OFFLINE) {
		await fetchMissing(ids, cached);
		rewriteMatches(cached);
	}

	const ddragon = await loadDDragon();
	const portraits = await resolvePortraits(players, ddragon);
	const matches = normalisePuuids(
		[...cached.values()].filter((m) => ids.has(m.id)),
		players
	);
	const seasons = Object.fromEntries(
		seasonList.map((season) => [
			season.year,
			aggregate({
				matches,
				roster: players,
				modes: MODES,
				champions: ddragon.champions,
				items: ddragon.items,
				seasonStart: season.start,
				seasonEnd: season.end,
				minDuoGames: MIN_DUO_GAMES,
			}),
		])
	);

	const site = {
		generatedAt: new Date().toISOString(),
		ddragonVersion: ddragon.version,
		minGames: MIN_GAMES,
		minDuoGames: MIN_DUO_GAMES,
		players: players.map(({ puuid, name, tag, iconId, level, retired }) => ({
			puuid,
			name,
			tag,
			iconId,
			level,
			...(retired && { retired }),
			...(portraits[puuid] && { portrait: portraits[puuid] }),
		})),
		currentSeason: seasonList.at(-1).year,
		seasons,
	};
	const out = path.resolve("data/site.json");
	fs.writeFileSync(out, JSON.stringify(site, null, "\t"), "utf-8");

	const summary = Object.entries(seasons)
		.map(([year, { modes }]) => `${year}: ${Object.values(modes).map((m) => `${m.label} ${m.totalGames}`).join(", ")}`)
		.join(" · ");
	console.log(`\n🏁 Wrote ${out} (${summary}) in ${fmtMins(Date.now() - started)}`);
}

main().catch((err) => {
	console.error(`\n❌ ${err.message}`);
	process.exit(1);
});
