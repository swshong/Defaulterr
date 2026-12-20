const express = require("express")
const crypto = require("crypto")
const fs = require("fs")
const axios = require("axios")
const logger = require("./logger")
const cron = require("node-cron")
const xml2js = require("xml2js")
const loadAndValidateYAML = require("./configBuilder")
const { STREAM_TYPES, resolveSelection } = require("./filters")

const config = loadAndValidateYAML()
const app = express()
app.disable("x-powered-by")
// The Tautulli payload is ~100 bytes. Refuse anything large, and refuse compressed bodies
// outright rather than inflating caller-supplied data.
app.use(express.json({ limit: "10kb", inflate: false }))

app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" })
})

const LIBRARIES = new Map()
const USERS = new Map()
const timestampsFile = process.argv[4] || "./last_run_timestamps.json"

// Pacing knobs. The defaults are deliberately gentle on Plex; the overrides exist for tests.
const STEP_DELAY_MS = Number(process.env.DEFAULTERR_STEP_DELAY_MS ?? 100)
const RETRY_DELAY_MS = Number(process.env.DEFAULTERR_RETRY_DELAY_MS ?? 30000)
const USER_REFRESH_MS = Number(process.env.DEFAULTERR_USER_REFRESH_MS ?? 15 * 60 * 1000)
const MAX_QUEUE = Number(process.env.DEFAULTERR_MAX_QUEUE ?? 100)
const PLEX_TV_URL = (process.env.DEFAULTERR_PLEX_TV_URL || "https://plex.tv").replace(/\/$/, "")

// Create an Axios instance with increased timeout and keep-alive
const axiosInstance = axios.create({
    baseURL: config.plex_server_url,
    headers: {
        "X-Plex-Token": config.plex_owner_token,
    },
    timeout: 120000,
    // Plex never redirects API calls. Refusing redirects means the X-Plex-Token header
    // (which, unlike Authorization, is not stripped on a cross-host redirect) cannot be
    // carried to another host.
    maxRedirects: 0,
    // Never let a request path override baseURL with an absolute URL.
    allowAbsoluteUrls: false,
})

// Plex ids (ratingKey, partId) are integers. Every id that goes into a request path is
// checked here, whether it came from the webhook or from a Plex response, so nothing
// else can be spliced into the URL.
const PLEX_ID_PATTERN = /^\d{1,12}$/
const isPlexId = (value) => (typeof value === "string" || typeof value === "number") && PLEX_ID_PATTERN.test(String(value))
const plexId = (value) => {
    if (!isPlexId(value)) throw new Error(`Invalid Plex id: ${JSON.stringify(value)}`)
    return Number(value)
}

// Utility to handle error logging
const handleAxiosError = (context, error) => {
    if (error.response) {
        logger.error(`Error ${context}: ${error.response.status} - ${error.response.statusText}`)
    } else if (error.request) {
        logger.error(`Error ${context}: No response received.`)
    } else {
        logger.error(`Error ${context}: ${error.message}`)
    }
}

// Function to delay execution
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Function to parse user details from XML
const getUserDetailsFromXml = async (xml) => {
    const parser = new xml2js.Parser()
    try {
        const result = await parser.parseStringPromise(xml)
        const sharedServers = result.MediaContainer.SharedServer || []
        const extractedData = sharedServers.map((server) => {
            const username = server.$.username
            const accessToken = server.$.accessToken
            return { username, accessToken }
        })
        return extractedData
    } catch (error) {
        throw new Error(`Error parsing XML: ${error.message}`)
    }
}

// Users shared on the server, as last reported by plex.tv
let sharedUsers = new Map()
let usersFetchedAt = 0
// `${libraryId}:${username}` -> { ok, at }
const accessCache = new Map()

// Rebuild USERS from the owner, plex.tv's shared-user list and managed_users.
// Called before every run and webhook, and refreshed from plex.tv at most every
// USER_REFRESH_MS, so people added to (or removed from) the server are picked up without a
// restart. If plex.tv cannot be reached the last known shared users are kept.
const refreshUsers = async ({ force = false } = {}) => {
    if (force || Date.now() - usersFetchedAt >= USER_REFRESH_MS) {
        try {
            const response = await axios.get(
                `${PLEX_TV_URL}/api/servers/${encodeURIComponent(config.plex_client_identifier)}/shared_servers`,
                {
                    headers: {
                        "X-Plex-Token": config.plex_owner_token,
                        Accept: "application/json",
                    },
                    timeout: 30000,
                    maxRedirects: 0,
                }
            )
            const filterUsernames = new Set(Object.values(config.groups).flat())
            const users = await getUserDetailsFromXml(response.data)
            sharedUsers = new Map(
                users
                    .filter((user) => filterUsernames.has(user.username) || filterUsernames.has("$ALL"))
                    .map((user) => [user.username, user.accessToken])
            )
            const firstFetch = usersFetchedAt === 0
            usersFetchedAt = Date.now()
            accessCache.clear()
            logger[firstFetch ? "info" : "debug"]("Fetched and stored user details successfully.")
        } catch (error) {
            logger.warn(
                `Could not fetch users with access to server: ${error.message}. Keeping the ${sharedUsers.size} already known.`
            )
        }
    }

    USERS.clear()
    if (config.plex_owner_name) USERS.set(config.plex_owner_name, config.plex_owner_token)
    sharedUsers.forEach((token, username) => USERS.set(username, token))
    // Managed user tokens come from the config, not plex.tv, and take precedence
    Object.entries(config.managed_users || {}).forEach(([user, token]) => {
        if (user && token) USERS.set(user, token)
    })
}

// Verify each token can access the API endpoint
const fetchUsersWithAccess = async (libraryName) => {
    const { id } = await fetchLibraryDetailsByName(libraryName)
    const usersWithAccess = new Map()
    const groups = config.filters[libraryName]

    for (const group in groups) {
        let usernames = config.groups[group]
        let users = []
        if (usernames.includes("$ALL")) {
            usernames = [...USERS.keys()]
        }
        for (const username of usernames) {
            // The same user is usually in several groups; ask Plex once and remember the answer
            const cacheKey = `${id}:${username}`
            const cached = accessCache.get(cacheKey)
            if (cached && Date.now() - cached.at < USER_REFRESH_MS) {
                if (cached.ok) users.push(username)
                continue
            }
            try {
                await axiosInstance.get(`/library/sections/${id}`, {
                    headers: { "X-Plex-Token": USERS.get(username) },
                    timeout: 30000,
                })
                logger.debug(
                    `Checking if user ${username} of group ${group} has access to library ${libraryName}... OK`
                )
                accessCache.set(cacheKey, { ok: true, at: Date.now() })
                users.push(username)
            } catch (error) {
                logger.warn(
                    `User ${username} of group ${group} can't access library ${libraryName}. They will be skipped during updates. ${error.message}`
                )
                // Remember a definite "no", but not a network error or a Plex hiccup
                if ([401, 403, 404].includes(error.response?.status)) {
                    accessCache.set(cacheKey, { ok: false, at: Date.now() })
                }
            }
            await delay(STEP_DELAY_MS)
        }
        usersWithAccess.set(group, users)
    }
    return usersWithAccess
}

// Setup Cron Job
const setupCronJob = () => {
    if (config.dry_run || !config.partial_run_cron_expression) return
    if (!cron.validate(config.partial_run_cron_expression))
        throw new Error(`Invalid cron expression: ${config.partial_run_cron_expression}`)
    let running = false
    cron.schedule(config.partial_run_cron_expression, async () => {
        if (running) {
            logger.warn("Previous scheduled run is still in progress. Skipping this one.")
            return
        }
        running = true
        try {
            logger.info(`Running scheduled partial run at ${new Date().toISOString()}`)
            await performPartialRun()
        } catch (error) {
            logger.error(`Scheduled run failed: ${error.message}`)
        } finally {
            running = false
        }
    })
    logger.info("Cron job set up successfully")
}

// Fetch all libraries and map by ID
const fetchAllLibraries = async () => {
    try {
        const { data } = await axiosInstance.get("/library/sections").catch(async (error) => {
            logger.error(`Error fetching libraries: ${error.message}. Retrying in 30 sec...`)
            for (let attempt = 1; attempt <= 10; attempt++) {
                await delay(RETRY_DELAY_MS)
                try {
                    return await axiosInstance.get("/library/sections")
                } catch (retryError) {
                    logger.error(
                        `Attempt ${attempt}/10 failed with error: ${retryError.message}. Retrying in 30 sec...`
                    )
                }
            }
            logger.error(`All attempts failed. Verify connection to Plex before restarting. Shutting down.`)
            process.exit(1)
        })
        const libraries = data?.MediaContainer?.Directory || []

        // Build the new map fully before swapping it in, and never let one bad entry stop the rest
        const mapped = new Map()
        for (const libraryName in config.filters) {
            const library = libraries.find((lib) => lib.title.toLowerCase() === libraryName.toLowerCase())
            if (!library) {
                logger.error(`Library '${libraryName}' not found in Plex. Check its name under 'filters'. Skipping it.`)
                continue
            }
            if (library.type !== "movie" && library.type !== "show") {
                logger.error(`Library '${libraryName}' has type '${library.type}'. Only 'movie' and 'show' are supported. Skipping it.`)
                continue
            }
            mapped.set(library.key, { name: library.title, type: library.type })
            logger.debug(`Mapped library: ${library.title} (ID: ${library.key}, Type: ${library.type})`)
        }
        LIBRARIES.clear()
        mapped.forEach((details, key) => LIBRARIES.set(key, details))

        logger.info("Fetched and mapped libraries")
    } catch (error) {
        handleAxiosError("fetching libraries", error)
    }
}

// Load last run timestamps from the file
const loadLastRunTimestamps = () => {
    if (!fs.existsSync(timestampsFile)) return {}
    try {
        const parsed = JSON.parse(fs.readFileSync(timestampsFile, "utf-8"))
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object")
        return parsed
    } catch (error) {
        logger.warn(
            `Timestamps file ${timestampsFile} is unreadable (${error.message}). Treating every library as never processed.`
        )
        return {}
    }
}

// Save the new last run timestamps to the file. Written to a temp file and renamed into
// place, so a crash or full disk mid-write cannot leave a truncated file behind.
const saveLastRunTimestamps = (timestamps) => {
    const tempFile = `${timestampsFile}.tmp`
    fs.writeFileSync(tempFile, JSON.stringify(timestamps, null, 2), "utf-8")
    fs.renameSync(tempFile, timestampsFile)
}

const PAGE_SIZE = 500

// Fetch the playable items (movies, or episodes for a show library) updated after a timestamp.
//
// Episodes are requested directly (type=4) rather than by walking shows, because Plex does not
// bump a show's updatedAt when one of its episodes is replaced or re-analysed. Comparing
// show-level timestamps therefore misses rewritten episodes entirely. The updatedAt filter is
// applied by the server and the result is paged, so a run no longer pulls the whole library.
// Returns null if the library could not be read, so the caller can leave its watermark alone.
const fetchUpdatedMediaItems = async (libraryId, libraryType, lastUpdatedAt) => {
    try {
        const params = { "updatedAt>>": lastUpdatedAt }
        if (libraryType === "show") params.type = 4

        const items = []
        const seen = new Set()
        for (let start = 0; ; start += PAGE_SIZE) {
            const { data } = await axiosInstance.get(`/library/sections/${libraryId}/all`, {
                params,
                headers: { "X-Plex-Container-Start": start, "X-Plex-Container-Size": PAGE_SIZE },
            })
            const page = data?.MediaContainer?.Metadata || []
            const fresh = page.filter((item) => !seen.has(item.ratingKey))
            fresh.forEach((item) => seen.add(item.ratingKey))
            items.push(...fresh)
            // stop on a short page, or if the server ignored paging and sent the same rows again
            if (page.length < PAGE_SIZE || fresh.length === 0) break
        }

        // The server already filtered; this guards against one that ignores the parameter
        return items.filter((item) => item.updatedAt > lastUpdatedAt)
    } catch (error) {
        handleAxiosError(`fetching updated media for Library ID ${libraryId}`, error)
        return null
    }
}

// Fetch streams for a specific media item (movie or episode)
const fetchStreamsForItem = async (itemId) => {
    try {
        const { data } = await axiosInstance.get(`/library/metadata/${plexId(itemId)}`)
        const metadata = data?.MediaContainer?.Metadata[0]
        var title = metadata?.title
        if (metadata?.type == 'episode') {
          title = `Episode ${metadata.index} - ${title}`
        }
        if (metadata?.parentTitle) {
          title = `${metadata?.parentTitle} - ${title}`
        }
        if (metadata?.grandparentTitle) {
          title = `${metadata?.grandparentTitle} - ${title}`
        }
        const part = data?.MediaContainer?.Metadata[0]?.Media[0]?.Part[0]
        if (!part || !part.id || !part.Stream) {
            logger.warn(`Item ID ${itemId} '${title}' has invalid media structure. Skipping.`)
            return { partId: itemId, title: title || 'title unknown', streams: [] }
        }
        const streams = part.Stream.filter((stream) => stream.streamType !== STREAM_TYPES.video)
        return { partId: part.id, title: title, streams: streams }
    } catch (error) {
        handleAxiosError(`fetching streams for Item ID ${itemId}`, error)
        return { partId: itemId, title: 'title unknown', streams: [] } // Return empty streams on error
    }
}

// Fetch all episodes of a season
const fetchStreamsForSeason = async (seasonId) => {
    try {
        const { data } = await axiosInstance.get(`/library/metadata/${plexId(seasonId)}/children`)
        const episodes = data?.MediaContainer?.Metadata || []
        if (episodes.length === 0) {
            logger.info(`No episodes found for '${data.parentTitle}' '${data.title}': Season ID ${seasonId}`)
            return []
        }
        // Fetch streams for each episode sequentially
        const streams = []
        for (const episode of episodes) {
            logger.debug(`Fetching '${episode.grandparentTitle}' ${episode.parentTitle} Episode ${episode.index}: '${episode.title}' streams`)
            const stream = await fetchStreamsForItem(episode.ratingKey)
            streams.push(stream)
            // Optional: Delay between fetching each episode to reduce load
            await delay(STEP_DELAY_MS)
        }
        return streams
    } catch (error) {
        handleAxiosError(`fetching episodes for Season ID ${seasonId}`, error)
        return []
    }
}

// Fetch all seasons of a show
const fetchStreamsForShow = async (showId) => {
    try {
        const { data } = await axiosInstance.get(`/library/metadata/${plexId(showId)}/children`)
        const seasons = data?.MediaContainer?.Metadata || []
        if (seasons.length === 0) {
            logger.warn(`No seasons found for Show ID ${showId}: '${data.title}'`)
            return []
        }
        const streams = []
        for (const season of seasons) {
            logger.debug(`Fetching '${season.parentTitle}' Season '${season.index}' streams`)
            const seasonStreams = await fetchStreamsForSeason(season.ratingKey)
            streams.push(...seasonStreams)
            // Optional: Delay between fetching each season to reduce load
            await delay(STEP_DELAY_MS)
        }
        return streams
    } catch (error) {
        handleAxiosError(`fetching seasons for Show ID ${showId}`, error)
        return []
    }
}

// Fetch library details by its name
const fetchLibraryDetailsByName = async (libraryName) => {
    try {
        for (const [key, details] of LIBRARIES.entries()) {
            if (details.name.toLowerCase() === libraryName.toLowerCase()) {
                return { id: key, type: details.type }
            }
        }
        throw new Error(`Library '${libraryName}' not found`)
    } catch (error) {
        handleAxiosError(`fetching library details for '${libraryName}'`, error)
        return { id: null, type: null }
    }
}

// Determine which streams should be updated based on filters
const identifyStreamsToUpdate = async (parts, filters) => {
    try {
        const streamsToUpdate = []

        for (const part of parts) {
            if (!part.streams || part.streams.length <= 1) {
                logger.info(`Part ID ${part.partId} ('${part.title}') has only one stream. Skipping.`)
                continue
            }

            const partUpdate = { partId: part.partId, title: part.title }

            const { audio, subtitles } = resolveSelection(part, filters)

            if (audio.id) {
                partUpdate.audioStreamId = audio.id
                logger.info(`Part ID ${part.partId} ('${part.title}'): match found for audio stream ${audio.extendedDisplayTitle}`)
            } else {
                logger.debug(`Part ID ${part.partId} ('${part.title}'): no match found for audio streams`)
            }
            if (subtitles.id >= 0) {
                partUpdate.subtitleStreamId = subtitles.id
                logger.info(
                    `Part ID ${part.partId} ('${part.title}'): ${
                        subtitles.id === 0
                            ? "subtitles disabled"
                            : `match found for subtitle stream ${subtitles.extendedDisplayTitle}`
                    }`
                )
            } else {
                logger.debug(`Part ID ${part.partId} ('${part.title}'): no match found for subtitle streams`)
            }

            if (partUpdate.audioStreamId || partUpdate.subtitleStreamId >= 0) {
                streamsToUpdate.push(partUpdate)
            }
        }
        return streamsToUpdate
    } catch (error) {
        logger.error(`Error while evaluating streams for filter: ${error.message}. Aborting`)
        return []
    }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const MAX_UPDATE_ATTEMPTS = 4

// Honour a Retry-After header given in seconds, capped so a bad value cannot stall a run
const retryAfterMs = (error) => {
    const seconds = Number(error.response?.headers?.["retry-after"])
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1000 : undefined
}

// Set the default streams on one part for one user. Resolves true on success, false otherwise.
// Network errors, 429 and 5xx are retried with backoff. Any other 4xx is permanent for this
// user and part (no access, age rating, item replaced under us), so it is reported once and
// skipped rather than retried. Nothing in here ends the process.
const postStreamUpdate = async (stream, username, group, token) => {
    const queryParams = new URLSearchParams()
    if (stream.audioStreamId) queryParams.append("audioStreamID", stream.audioStreamId)
    if (stream.subtitleStreamId >= 0) queryParams.append("subtitleStreamID", stream.subtitleStreamId)
    const what = [
        stream.audioStreamId ? `Audio ID ${stream.audioStreamId}` : "",
        stream.subtitleStreamId >= 0 ? `Subtitle ID ${stream.subtitleStreamId}` : "",
    ]
        .filter(Boolean)
        .join(" and ")
    const target = `part ${stream.partId} for user ${username} in group ${group}`

    if (!isPlexId(stream.partId)) {
        logger.warn(`Update ${what} on ${target}: SKIPPED (invalid part id)`)
        return false
    }
    const path = `/library/parts/${plexId(stream.partId)}?${queryParams.toString()}`

    if (config.dry_run) {
        logger.info(`DRY RUN: would set ${what} on ${target}`)
        return true
    }

    for (let attempt = 1; attempt <= MAX_UPDATE_ATTEMPTS; attempt++) {
        try {
            await axiosInstance.post(
                path,
                {},
                { headers: { "X-Plex-Token": token } }
            )
            logger.debug(`Update ${what} on ${target}: SUCCESS`)
            return true
        } catch (error) {
            const status = error.response?.status
            const reason = status ? `HTTP ${status}` : error.message
            const retryable = !error.response || RETRYABLE_STATUS.has(status)
            if (!retryable || attempt === MAX_UPDATE_ATTEMPTS) {
                logger.warn(
                    `Update ${what} on ${target}: FAILED (${reason})${
                        status === 403
                            ? ". This could be because of age ratings, ensure they can access ALL items in the library"
                            : ""
                    }`
                )
                return false
            }
            const wait = retryAfterMs(error) ?? RETRY_DELAY_MS * attempt
            logger.warn(
                `Update on ${target} failed (${reason}). Retry ${attempt}/${MAX_UPDATE_ATTEMPTS - 1} in ${Math.round(wait / 1000)}s`
            )
            await delay(wait)
        }
    }
    return false
}

// Apply one part's updates. Groups are applied in config order, so a group listed later
// deliberately overrides an earlier one for users who are in both.
const applyUpdates = async (updatesByGroup, usersWithAccess) => {
    for (const [group, streams] of Object.entries(updatesByGroup)) {
        const usernames = usersWithAccess.get(group) || []
        if (usernames.length === 0) {
            logger.warn(`No users found in group '${group}'. Skipping update.`)
            continue
        }
        for (const stream of streams) {
            let succeeded = 0
            for (const username of usernames) {
                const token = USERS.get(username)
                if (!token) {
                    logger.warn(`No access token found for user ${username}. Skipping update.`)
                    continue
                }
                if (await postStreamUpdate(stream, username, group, token)) succeeded++
                await delay(STEP_DELAY_MS)
            }
            logger.info(`Part ID ${stream.partId}: group ${group} updated for ${succeeded}/${usernames.length} users`)
        }
    }
}

// All writes for one part happen under this lock, so a scheduled run and a webhook that reach
// the same item can never interleave their per-group passes (group order is significant).
// It is held per part, not per run, so a webhook waits for at most one item of a long run.
let itemLock = Promise.resolve()
const withItemLock = (fn) => {
    const run = itemLock.then(fn, fn)
    itemLock = run.catch(() => {})
    return run
}

// Evaluate every group's filters against each part and apply the result.
// With usersWithAccess === null this only evaluates and logs (the startup dry run).
const processParts = async (parts, libraryName, usersWithAccess) => {
    const groupFilters = config.filters[libraryName]
    for (const part of parts) {
        const updatesByGroup = {}
        for (const group in groupFilters) {
            const matchedStreams = await identifyStreamsToUpdate([part], groupFilters[group])
            if (matchedStreams.length > 0) updatesByGroup[group] = matchedStreams
        }
        if (usersWithAccess && Object.keys(updatesByGroup).length > 0) {
            await withItemLock(() => applyUpdates(updatesByGroup, usersWithAccess))
        }
        await delay(STEP_DELAY_MS)
    }
}

// Identify streams for dry run
const identifyStreamsForDryRun = async () => {
    for (const libraryName in config.filters) {
        logger.info(`Processing library for dry run: ${libraryName}`)
        const { id, type } = await fetchLibraryDetailsByName(libraryName)
        if (!id || !type) {
            logger.warn(`Library '${libraryName}' details are incomplete. Skipping.`)
            continue
        }
        const items = (await fetchUpdatedMediaItems(id, type, 0)) || []
        for (const item of items) {
            await processParts([await fetchStreamsForItem(item.ratingKey)], libraryName, null)
        }
    }
}

// Dry run to identify streams without applying updates
const performDryRun = async () => {
    await fetchAllLibraries()
    logger.info("STARTING DRY RUN. NO CHANGES WILL BE MADE.")
    await identifyStreamsForDryRun()
    logger.info("DRY RUN COMPLETE.")
}

// Partial run: process items updated since last run
const performPartialRun = async (cleanRun) => {
    await refreshUsers()
    await fetchAllLibraries()

    logger.info(`STARTING ${cleanRun ? "CLEAN" : "PARTIAL"} RUN`)

    const lastRunTimestamps = cleanRun ? {} : loadLastRunTimestamps()
    const newTimestamps = {}

    for (const libraryName in config.filters) {
        logger.info(`Processing library: ${libraryName}`)
        const { id, type } = await fetchLibraryDetailsByName(libraryName)
        if (!id || !type) {
            logger.warn(`Library '${libraryName}' details are incomplete. Skipping.`)
            continue
        }
        const lastUpdatedAt = lastRunTimestamps[libraryName] || 0

        // Fetch updated media items based on updatedAt timestamp
        const updatedItems = await fetchUpdatedMediaItems(id, type, lastUpdatedAt)
        if (updatedItems === null) {
            logger.warn(`Could not read library ${libraryName}. Leaving it for the next run`)
            continue
        }
        if (updatedItems.length === 0) {
            logger.info(`No changes detected in library ${libraryName} since the last run`)
            continue
        }

        const usersWithAccess = await fetchUsersWithAccess(libraryName)
        if (![...usersWithAccess.values()].some((users) => users.length > 0)) {
            logger.warn(`No users have access to library ${libraryName}. Skipping`)
            continue
        }

        logger.info(`${updatedItems.length} item(s) changed in library ${libraryName} since the last run`)
        for (const item of updatedItems) {
            await processParts([await fetchStreamsForItem(item.ratingKey)], libraryName, usersWithAccess)
        }

        // Update the timestamp for the current library
        const latestUpdatedAt = updatedItems.reduce((latest, item) => Math.max(latest, item.updatedAt), lastUpdatedAt)
        newTimestamps[libraryName] = latestUpdatedAt
    }

    // Save the updated timestamps for future runs
    if (Object.keys(newTimestamps).length > 0) saveLastRunTimestamps({ ...lastRunTimestamps, ...newTimestamps })

    logger.info(`FINISHED ${cleanRun ? "CLEAN" : "PARTIAL"} RUN`)
}

const WEBHOOK_TYPES = new Set(["movie", "show", "season", "episode"])
// Plex ids are short decimal strings. Anything else is rejected before it can be interpolated
// into a request path or written to the log.

// Constant-time comparison. Both sides are hashed first so their lengths cannot leak either.
const secretMatches = (provided) => {
    const digest = (value) => crypto.createHash("sha256").update(String(value)).digest()
    return crypto.timingSafeEqual(digest(config.webhook_secret), digest(typeof provided === "string" ? provided : ""))
}

const handleWebhook = async (type, libraryId, mediaId) => {
    logger.info(`Tautulli webhook received for ${type} ${mediaId}. Processing...`)
    await refreshUsers()

    let libraryName = LIBRARIES.get(libraryId)?.name
    if (!libraryName) {
        // This only triggers if something goes wrong in Tautulli/Plex. Quick refresh should fix it.
        logger.info(`Library ID ${libraryId} not found in filters. Attempting library refresh...`)
        await fetchAllLibraries()

        libraryName = LIBRARIES.get(libraryId)?.name
        if (!libraryName) {
            logger.info(`Library ID ${libraryId} not found in filters. Ending request`)
            return
        }
    }

    const usersWithAccess = await fetchUsersWithAccess(libraryName)

    let parts = []
    if (type === "movie" || type === "episode") {
        parts = [await fetchStreamsForItem(mediaId)]
    } else if (type === "show") {
        parts = await fetchStreamsForShow(mediaId)
    } else if (type === "season") {
        parts = await fetchStreamsForSeason(mediaId)
    }
    await processParts(parts, libraryName, usersWithAccess)

    logger.info("Tautulli webhook finished")
}

// Webhooks are acknowledged immediately and worked through one at a time, so a burst cannot
// fan out into unbounded concurrent Plex traffic. Past MAX_QUEUE pending, new ones are refused.
let webhookTail = Promise.resolve()
let webhooksPending = 0

// Tautulli webhook for new items
app.post("/webhook", (req, res) => {
    if (config.webhook_secret && !secretMatches(req.get("X-Defaulterr-Secret"))) {
        logger.warn("Webhook rejected: missing or incorrect X-Defaulterr-Secret header")
        return res.status(401).send("Unauthorized")
    }

    const { type, libraryId, mediaId } = req.body || {}
    if (!WEBHOOK_TYPES.has(type) || !isPlexId(libraryId) || !isPlexId(mediaId)) {
        logger.warn("Webhook rejected: payload must be { type, libraryId, mediaId } with numeric ids")
        return res.status(400).send("Invalid payload")
    }

    if (webhooksPending >= MAX_QUEUE) {
        logger.warn(`Webhook rejected: ${webhooksPending} already pending`)
        return res.status(503).set("Retry-After", "60").send("Busy")
    }

    webhooksPending++
    webhookTail = webhookTail
        .then(() => handleWebhook(type, String(libraryId), String(mediaId)))
        .catch((error) => logger.error(`Error processing webhook: ${error.message}`))
        .finally(() => webhooksPending--)
    return res.status(202).send("Queued")
})

// Handle uncaught exceptions and unhandled rejections
process.on("uncaughtException", (error) => logger.error(`Uncaught exception: ${error.message}`))
process.on("unhandledRejection", (reason) => logger.error(`Unhandled rejection: ${reason}`))

// Initializing the application
const PORT = process.env.PORT || 3184
const server = app.listen(PORT, async () => {
    logger.info(`Server is running on port ${PORT}`)
    try {
        await refreshUsers({ force: true })
        if (USERS.size === 0) throw new Error("No users with access to libraries detected")

        if (config.dry_run) await performDryRun()
        else if (config.partial_run_on_start) await performPartialRun()
        else if (config.clean_run_on_start) await performPartialRun(config.clean_run_on_start)
        else await fetchAllLibraries()

        setupCronJob()
    } catch (error) {
        logger.error(`Error initializing the application: ${error.message}`)
        process.exit(1)
    }
})

// node runs as PID 1 in the container, where SIGTERM has no default action. Without a handler
// `docker stop` waits out its full timeout and then kills the process.
const shutdown = (signal) => {
    logger.info(`Received ${signal}. Shutting down.`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
}
process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
