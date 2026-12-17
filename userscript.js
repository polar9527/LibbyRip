// ==UserScript==
// @name          LibreGRAB
// @namespace     http://tampermonkey.net/
// @version       2026-12-17.1
// @description   Export EPUB, MP3 and chapter archives with bounded parallelism.
// @author        PsychedelicPalimpsest
// @license       MIT
// @supportURL    https://github.com/PsychedelicPalimpsest/LibbyRip/issues
// @match         *://*.listen.libbyapp.com/*
// @match         *://*.listen.overdrive.com/*
// @match         *://*.read.libbyapp.com/?*
// @match         *://*.read.overdrive.com/?*
// @run-at        document-start
// @icon          https://www.google.com/s2/favicons?sz=64&domain=libbyapp.com
// @grant         none
// @downloadURL https://update.greasyfork.org/scripts/498782/LibreGRAB.user.js
// @updateURL https://update.greasyfork.org/scripts/498782/LibreGRAB.meta.js
// ==/UserScript==

// Install the page-specific handlers at document-start. Heavy dependencies
// are loaded only after the user starts an export.
(function () {
    function mainCode() {
        'use strict';

        const EXPORT_VERSION = '2026-12-17.1';
        const isAudio = location.hostname.split('.')[1] === 'listen';
        const ASSET_CONCURRENCY = 6;
        const DOWNLOAD_CONCURRENCY = 3;
        // Limit extra work when grouping neighboring sources. One indivisible
        // chapter can span more than these limits and is always kept intact.
        const MAX_BATCH_BYTES = 64 * 1024 * 1024;
        const MAX_BATCH_PARTS = 4;
        const MAX_BATCH_CHAPTERS = 32;
        let busy = false;
        let BIF;
        let downloadElem;

        function addFFmpegJs() {
            if (typeof window.createFFmpeg === 'function') return Promise.resolve(window.createFFmpeg);
            return new Promise((resolve, reject) => {
                const tag = document.createElement('script');
                tag.src = 'https://github.com/PsychedelicPalimpsest/FFmpeg-js/releases/download/14/0.12.5.bundle.js';
                const timer = setTimeout(() => finish(new Error('FFmpeg download timed out. Check your connection and try again.')), 120000);
                function finish(error) {
                    clearTimeout(timer);
                    tag.onload = tag.onerror = null;
                    tag.remove();
                    if (error) reject(error);
                    else resolve(window.createFFmpeg);
                }
                tag.onerror = () => finish(new Error('Could not load FFmpeg. The browser may have blocked the script or network request.'));
                tag.onload = () => finish(typeof window.createFFmpeg === 'function' ? null : new Error('The FFmpeg script did not provide createFFmpeg.'));
                (document.head || document.documentElement).appendChild(tag);
            });
        }

        let clientZipPromise = null;
        function getDownloadZip() {
            if (clientZipPromise) return clientZipPromise;
            // Keep the library private and lazy; another script's window.downloadZip
            // must not determine the names written into this export.
            clientZipPromise = new Promise((resolve, reject) => {
                const controller = new AbortController();
                const timer = setTimeout(() => {
                    controller.abort();
                    finish(new Error('ZIP library loading timed out. Check your connection and try again.'));
                }, 45000);
                let settled = false;
                function finish(error, writer) {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    delete window.__libregrabZipReadyV2;
                    if (error) reject(error);
                    else resolve(writer);
                }
                window.__libregrabZipReadyV2 = writer => {
                    if (typeof writer !== 'function') return finish(new Error('The ZIP library did not initialize correctly.'));
                    finish(null, writer);
                };
                fetch('https://unpkg.com/client-zip@2.5.0/worker.js', { signal: controller.signal })
                    .then(response => {
                        if (!response.ok) throw new Error('ZIP library download failed: HTTP ' + response.status);
                        return response.text();
                    })
                    .then(code => {
                        if (settled) return;
                        const tag = document.createElement('script');
                        tag.textContent = '(function(){\n' + code + '\nwindow.__libregrabZipReadyV2?.(downloadZip);\n})();';
                        (document.documentElement || document.head).appendChild(tag);
                        tag.remove();
                    })
                    .catch(error => finish(error));
            }).catch(error => {
                clientZipPromise = null;
                throw error;
            });
            return clientZipPromise;
        }

        const CSS = `
        .pNav{
            background-color: red;
            width: 100%;
            display: flex;
            justify-content: space-between;
        }
        .pLink{
            color: blue;
            text-decoration-line: underline;
            padding: .25em;
            font-size: 1em;
        }
        .foldMenu{
            position: absolute;
            width: 100%;
            height: 0%;
            z-index: 1000;

            background-color: grey;
            color: white;

            overflow-x: hidden;
            overflow-y: scroll;

            transition: height 0.3s
        }
        .active{
            height: 40%;
            border: double;
        }
        .pChapLabel{
            font-size: 2em;
        }`;
        // Start a small window of work. Consume in order so ZIP entries remain
        // deterministic even when network responses arrive out of order.
        async function* mapLimited(items, limit, task) {
            const pending = [];
            let next = 0;
            function enqueue() {
                if (next >= items.length) return;
                const i = next++;
                // Observe errors as soon as they occur, even while an earlier item is pending.
                pending.push(Promise.resolve().then(() => task(items[i], i)).then(
                    value => ({ value }), error => ({ error })
                ));
            }
            for (let n = 0; n < limit; n++) enqueue();
            while (pending.length) {
                const result = await pending.shift();
                if ('error' in result) throw result.error;
                enqueue();
                yield result.value;
            }
        }

        let scrollPending = false;
        function appendExportMessage(message) {
            const line = document.createElement('div');
            line.style.whiteSpace = 'pre-wrap';
            line.textContent = message;
            downloadElem.appendChild(line);
            if (!scrollPending) {
                scrollPending = true;
                requestAnimationFrame(() => {
                    scrollPending = false;
                    downloadElem.scrollTop = downloadElem.scrollHeight;
                });
            }
            return line;
        }

        let lastExportObjectUrl = null;
        async function runExport(label, action) {
            if (busy) return;
            busy = true;
            try {
                if (lastExportObjectUrl) URL.revokeObjectURL(lastExportObjectUrl);
                lastExportObjectUrl = null;
                downloadElem.replaceChildren();
                downloadElem.classList.add('active');
                appendExportMessage(`LibreGRAB ${EXPORT_VERSION} — ${label}`);
                // The action must open the picker before its first long-running await.
                await action();
            } catch (error) {
                if (error?.name === 'AbortError') {
                    appendExportMessage('Export cancelled.');
                } else {
                    console.error(`[LibreGRAB] ${label} failed`, error);
                    appendExportMessage(`${label} failed: ${error?.message || error}`);
                }
            } finally {
                busy = false;
            }
        }

        const saveTypes = {
            zip: ['ZIP Archive', 'application/zip'],
            mp3: ['MP3 Audio', 'audio/mpeg'],
            epub: ['EPUB eBook', 'application/epub+zip'],
        };
        async function chooseExportHandle(filename, extension) {
            if (typeof window.showSaveFilePicker !== 'function') return null;
            const [description, mime] = saveTypes[extension];
            try {
                return await window.showSaveFilePicker({
                    suggestedName: filename,
                    types: [{ description, accept: { [mime]: ['.' + extension] } }],
                });
            } catch (error) {
                if (error.name !== 'SecurityError') throw error;
                appendExportMessage('The save dialog is unavailable. Use the manual save link when ready.');
                return null;
            }
        }

        async function saveExportBlob(blob, filename, handle) {
            // Keep the result available for a real user click; do not discard it
            // after an automatic download that the browser may silently block.
            if (handle) {
                let writable;
                try {
                    writable = await handle.createWritable();
                    await writable.write(blob);
                    await writable.close();
                    appendExportMessage('Saved: ' + handle.name);
                    return;
                } catch (error) {
                    if (writable) { try { await writable.abort(); } catch (_) {} }
                    appendExportMessage('Could not write to the selected file: ' + error.message + '. Use the link below to save it again.');
                }
            }
            if (lastExportObjectUrl) URL.revokeObjectURL(lastExportObjectUrl);
            lastExportObjectUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = lastExportObjectUrl;
            link.download = filename;
            link.className = 'pLink';
            link.style.display = 'block';
            link.textContent = 'Click to save: ' + filename;
            downloadElem.appendChild(link);
            appendExportMessage('The file is ready but has not been saved. Click the link above; it remains available until the next export.');
        }

        async function verifyZipFileNames(blob, expectedNames) {
            // Read the actual central directory, independently of the writer API.
            const tailStart = Math.max(0, blob.size - 65557);
            const tail = new DataView(await blob.slice(tailStart).arrayBuffer());
            let end = -1;
            for (let at = tail.byteLength - 22; at >= 0; at--) {
                if (tail.getUint32(at, true) === 0x06054b50 && at + 22 + tail.getUint16(at + 20, true) === tail.byteLength) {
                    end = at;
                    break;
                }
            }
            if (end < 0) throw new Error('Incomplete ZIP: the end of the central directory was not found.');
            let count = tail.getUint16(end + 10, true);
            let size = tail.getUint32(end + 12, true);
            let offset = tail.getUint32(end + 16, true);
            if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
                const locatorAt = tailStart + end - 20;
                const locator = new DataView(await blob.slice(locatorAt, locatorAt + 20).arrayBuffer());
                if (locator.byteLength !== 20 || locator.getUint32(0, true) !== 0x07064b50) throw new Error('Invalid ZIP64 directory locator.');
                const zip64Offset = Number(locator.getBigUint64(8, true));
                if (!Number.isSafeInteger(zip64Offset)) throw new Error('The ZIP64 directory offset is too large.');
                const zip64 = new DataView(await blob.slice(zip64Offset, zip64Offset + 56).arrayBuffer());
                if (zip64.byteLength !== 56 || zip64.getUint32(0, true) !== 0x06064b50) throw new Error('Invalid ZIP64 end of central directory.');
                count = Number(zip64.getBigUint64(32, true));
                size = Number(zip64.getBigUint64(40, true));
                offset = Number(zip64.getBigUint64(48, true));
            }
            if (count !== expectedNames.length || !Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset + size > blob.size) {
                throw new Error('The ZIP entry count or central directory offset does not match the export plan.');
            }
            // Small archives usually have the complete directory in the tail already.
            const bytes = offset >= tailStart
                ? new Uint8Array(tail.buffer, offset - tailStart, size)
                : new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
            const directory = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const decoder = new TextDecoder('utf-8', { fatal: true });
            let at = 0;
            for (const expected of expectedNames) {
                if (at + 46 > bytes.length || directory.getUint32(at, true) !== 0x02014b50) throw new Error('The ZIP central directory is corrupt.');
                const nameLength = directory.getUint16(at + 28, true);
                const next = at + 46 + nameLength + directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
                if (next > bytes.length) throw new Error('The ZIP central directory is truncated.');
                const actual = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
                if (actual !== expected) throw new Error(`ZIP filename verification failed: expected ${expected}, got ${actual}`);
                at = next;
            }
        }

        // Each archive has a single producer. Open the destination first so the
        // manual-save fallback never has to replay downloads or FFmpeg work.
        async function saveZip(createEntries, names, handle, filename) {
            if (!names.length || names.some(name => !name) || new Set(names).size !== names.length) {
                throw new Error('The ZIP export plan contains empty or duplicate filenames.');
            }
            const writer = await getDownloadZip();
            const controller = new AbortController();
            const { signal } = controller;
            let writable, iterator, closing, inputError, cleanupError;
            let count = 0;
            const stored = [];
            function close(reason) {
                if (closing) return closing;
                controller.abort(reason);
                // client-zip calls throw() without awaiting it on cancellation.
                closing = Promise.resolve().then(() => iterator?.return?.()).catch(error => {
                    cleanupError = error;
                });
                return closing;
            }
            const checked = {
                [Symbol.asyncIterator]() { return this; },
                async next() {
                    try {
                        for (;;) {
                            signal.throwIfAborted();
                            const item = await iterator.next();
                            signal.throwIfAborted();
                            if (item.done) {
                                if (count !== names.length) throw new Error(`Incomplete ZIP: expected ${names.length} entries, got ${count}.`);
                                return item;
                            }
                            if (count >= names.length || item.value?.name !== names[count]) {
                                throw new Error(`ZIP filename mismatch at entry ${count + 1}: ${item.value?.name}`);
                            }
                            count++;
                            // A missing optional EPUB asset is reported and omitted.
                            if (item.value.skip) continue;
                            stored.push(item.value.name);
                            return item;
                        }
                    } catch (error) {
                        inputError = error;
                        throw error;
                    }
                },
                throw: close,
                return: close,
            };
            try {
                if (handle) {
                    try {
                        writable = await handle.createWritable();
                    } catch (error) {
                        if (error.name === 'AbortError') throw error;
                        appendExportMessage('Cannot open the destination. A manual save link will be provided.');
                    }
                }
                iterator = createEntries(signal);
                const archive = writer(checked);
                if (writable) {
                    await archive.body.pipeTo(writable);
                    writable = null;
                    await verifyZipFileNames(await handle.getFile(), stored);
                    appendExportMessage('Saved and verified: ' + handle.name);
                } else {
                    const blob = await archive.blob();
                    await verifyZipFileNames(blob, stored);
                    const data = filename.endsWith('.epub') ? blob.slice(0, blob.size, 'application/epub+zip') : blob;
                    await saveExportBlob(data, filename, null);
                }
            } catch (error) {
                close(error);
                if (writable) {
                    try { await writable.abort(error); } catch (_) { /* pipeTo may have aborted it. */ }
                }
                throw inputError || error;
            } finally {
                await close();
            }
            if (cleanupError) throw cleanupError;
        }

        // Audiobook controls
        let odreadCmptParams = null;
        if (isAudio) {
            const parse = JSON.parse;
            JSON.parse = function (...args) {
                const result = parse(...args);
                const params = result?.b?.['-odread-cmpt-params'];
                if (params != null) odreadCmptParams = Array.from(params);
                return result;
            };
        }

        const capturedPlayerUrls = new Map();
        function partKeyFromUrl(u){
            try { return decodeURIComponent(new URL(u, location.href).pathname.split("/").pop()); }
            catch (e) { return null; }
        }
        function recordPlayerUrl(u){
            try {
                if (typeof u !== "string" || u.indexOf(".mp3") === -1) return;
                let key = partKeyFromUrl(u);
                if (key && !capturedPlayerUrls.has(key)) {
                    capturedPlayerUrls.set(key, u);
                }
            } catch (e) {}
        }
        function mergePerformanceMediaUrls(){
            try {
                let entries = performance.getEntriesByType("resource") || [];
                for (let i = 0; i < entries.length; i++) {
                    let en = entries[i];
                    if ((en.initiatorType === "audio" || en.initiatorType === "media") && en.name) recordPlayerUrl(en.name);
                }
            } catch (e) {}
        }

        const audioBookNav = `
            <a class="pLink" id="chap"> <h1> View audio parts </h1> </a>
            <a class="pLink" id="down"> <h1> Export as MP3 </h1> </a>
            <a class="pLink" id="exp"> <h1> Export audiobook · Chapter ZIP </h1> </a>
        `;
        const chaptersMenu = `
            <h2>Original audio files: {CHAPTERS}</h2>
            <p>To split audio using chapter metadata, click Export audiobook · Chapter ZIP.</p>
            <button class="shibui-button" style="background-color: white" id="dumpAll"> Download all </button>
            <button class="shibui-button" style="background-color: white" id="originalZip"> Original files ZIP </button><br>
        `;
        let chapterMenuElem;
        let libreShadowHost = null;
        let libreShadowRoot = null;

        function createPanel(parent) {
            const panel = document.createElement('div');
            panel.className = 'foldMenu';
            panel.tabIndex = -1;
            parent.appendChild(panel);
            return panel;
        }

        function buildAudioUi() {
            const nav = document.createElement('div');
            nav.innerHTML = audioBookNav;
            nav.querySelector('#chap').onclick = viewChapters;
            nav.querySelector('#down').onclick = () => exportAudio('mp3');
            nav.querySelector('#exp').onclick = () => exportAudio('chapters');
            nav.className = 'pNav';
            const pbar = document.querySelector('.nav-progress-bar');
            pbar.insertBefore(libreShadowHost, pbar.children[1] || null);
            libreShadowRoot.appendChild(nav);

            chapterMenuElem = createPanel(libreShadowRoot);
            const count = BIF.objects.spool.components.length;
            chapterMenuElem.innerHTML = chaptersMenu.replace('{CHAPTERS}', count);
            chapterMenuElem.querySelector('#originalZip').onclick = () => exportAudio('zip');
            chapterMenuElem.querySelector('#dumpAll').onclick = downloadAllParts;
            downloadElem = createPanel(libreShadowRoot);
        }

        function getUrls(){
            let ret = [];
            for (let spine of BIF.objects.spool.components){
                let partFile = null;
                try { partFile = decodeURIComponent(spine.meta.path); } catch (e) { partFile = spine.meta.path; }
                let captured = partFile ? capturedPlayerUrls.get(partFile) : null;
                let data = {

                    url: captured || location.origin + "/" + spine.meta.path + "?" + (odreadCmptParams || [])[spine.spinePosition],
                    index : spine.meta["-odread-spine-position"],
                    spinePosition: spine.spinePosition,
                    // File numbering follows list order, independently of player metadata.
                    fileNumber: ret.length + 1,
                    duration: spine.meta["audio-duration"],
                    size: spine.meta["-odread-file-bytes"],
                    type: spine.meta["media-type"]
                };
                ret.push(data);
            }
            return ret;
        }

        function cleanName(value, fallback, limit) {
            let text = String(value || fallback).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
                .trim().replace(/[. ]+$/g, '') || fallback;
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(text)) text = '_' + text;
            // Avoid cutting a surrogate pair at the filename limit.
            if (text.length <= limit) return text;
            if (/[\uD800-\uDBFF]/.test(text[limit - 1])) limit--;
            return text.slice(0, limit).replace(/[. ]+$/g, '') || fallback;
        }

        function makeAudioNames(items, title, chapters = false) {
            const width = Math.max(3, String(items.length).length);
            const book = cleanName(title, 'Audiobook', chapters ? 140 : 240 - width - 7);
            const chapterLimit = 240 - book.length - width - 10;
            return items.map((item, index) => {
                const number = String(index + 1).padStart(width, '0');
                const suffix = chapters ? ' - ' + cleanName(item.title, 'Chapter', chapterLimit) : '';
                return `${book} - ${number}${suffix}.mp3`;
            });
        }

        function orderChapterSourceUrls(urls, metadata) {
            if (urls.length !== metadata.spine.length) {
                throw new Error(`The audio file count does not match metadata.spine (${urls.length}/${metadata.spine.length}). Cannot split chapters reliably.`);
            }
            const ordered = new Array(metadata.spine.length);
            function position(value) {
                if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return null;
                if (typeof value !== 'number' && typeof value !== 'string') return null;
                const number = Number(value);
                return Number.isInteger(number) && number >= 0 && number < ordered.length ? number : null;
            }
            for (const url of urls) {
                const index = position(url.index);
                const fallback = position(url.spinePosition);
                if (index !== null && fallback !== null && index !== fallback) {
                    throw new Error('The audio file ordering fields disagree. Cannot reliably match metadata.spine.');
                }
                const selected = index !== null ? index : fallback;
                if (selected === null || ordered[selected]) throw new Error('An audio file spine index is missing or duplicated. Cannot split chapters reliably.');
                ordered[selected] = url;
            }
            return ordered;
        }

        async function downloadAudioPart(part, filename) {
            const blob = await fetchAudio(part, filename);
            const blobUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = filename;
            document.body.appendChild(link);
            try {
                link.click();
            } finally {
                link.remove();
                // Give the browser time to start saving before releasing the blob.
                setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
            }
        }

        async function downloadAllParts(event) {
            const button = event.currentTarget;
            button.disabled = true;
            try {
                const parts = getUrls();
                const names = makeAudioNames(parts, BIF.map.title?.main);
                const results = mapLimited(parts, DOWNLOAD_CONCURRENCY, async (part, i) => {
                    try {
                        await downloadAudioPart(part, names[i]);
                    } catch (error) {
                        return error.message;
                    }
                });
                const failures = [];
                for await (const error of results) if (error) failures.push(error);
                if (failures.length) alert(`${failures.length} audio download(s) failed.\n${failures.join('\n')}`);
            } catch (error) {
                alert('Download failed: ' + error.message);
            } finally {
                button.disabled = false;
            }
        }

        let partsRendered = false;
        function viewChapters() {
            if (!partsRendered) {
                const parts = getUrls();
                const names = makeAudioNames(parts, BIF.map.title?.main);
                const list = document.createDocumentFragment();
                parts.forEach((part, index) => {
                    const label = document.createElement('span');
                    label.className = 'pChapLabel';
                    label.textContent = '#' + part.fileNumber;
                    const audio = document.createElement('audio');
                    audio.controls = true;
                    audio.preload = 'none';
                    audio.setAttribute('controlsList', 'nodownload');
                    const source = document.createElement('source');
                    source.src = part.url;
                    source.type = part.type;
                    audio.appendChild(source);

                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'shibui-button';
                    button.style.cssText = 'background-color:white;color:black';
                    button.textContent = 'Download MP3 #' + part.fileNumber;
                    button.onclick = async () => {
                        button.disabled = true;
                        try {
                            const current = getUrls()[index];
                            if (!current) throw new Error('Audio part is no longer available. Refresh the page.');
                            await downloadAudioPart(current, names[index]);
                        } catch (error) {
                            alert('Download failed: ' + error.message);
                        } finally {
                            button.disabled = false;
                        }
                    };
                    list.append(label, document.createElement('br'), audio, button, document.createElement('br'));
                });
                chapterMenuElem.appendChild(list);
                partsRendered = true;
            }
            chapterMenuElem.classList.toggle('active');
        }

        function getAuthorString(metadata) {
            return (metadata.creator || []).filter(creator => creator.role === 'author')
                .map(creator => creator.name).filter(Boolean).join(', ');
        }

        // Resolve artwork at runtime only. Exported JSON contains no cover URL.
        function getCoverUrl() {
            const cover = BIF.root?.querySelector?.('image');
            return cover?.getAttribute('href') || cover?.getAttribute('xlink:href') || null;
        }

        function getMetadata() {
            const { map } = BIF;
            const pathIndex = new Map();
            const metadata = {
                title: map.title.main,
                description: map.description,
                creator: map.creator,
                spine: map.spine.map((part, i) => {
                    const path = part['-odread-original-path'];
                    // Preserve indexOf's first match for duplicate paths.
                    if (!pathIndex.has(path)) pathIndex.set(path, i);
                    return { duration: part['audio-duration'], type: part['media-type'], bitrate: part['audio-bitrate'] };
                }),
            };
            if (Array.isArray(map.nav?.toc)) {
                metadata.chapters = map.nav.toc.map(chapter => {
                    const [path, fragment] = String(chapter.path || '').split('#');
                    return {
                        title: chapter.title,
                        spine: pathIndex.get(path) ?? -1,
                        offset: fragment == null ? 0 : Number.parseFloat(fragment),
                    };
                });
            }
            return metadata;
        }

        async function createMetadata(metadata) {
            const files = [{ name: 'metadata/metadata.json', input: JSON.stringify(metadata, null, 2) }];
            const coverUrl = getCoverUrl();
            if (coverUrl) {
                try {
                    const blob = await fetchBlob(coverUrl, 'Cover image', { timeoutMs: 30000 });
                    const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
                    const extension = extensions[blob.type.split(';')[0]];
                    if (extension) files.unshift({ name: 'metadata/cover.' + extension, input: blob });
                } catch (error) {
                    appendExportMessage('Could not download the cover. Continuing with the audio export: ' + error.message);
                }
            }
            return files;
        }

        function generateTOCFFmpeg(metadata) {
            if (!Array.isArray(metadata.chapters) || !metadata.chapters.length ||
                !Array.isArray(metadata.spine) || !metadata.spine.length) return null;

            const durations = metadata.spine.map(part => Number(part.duration));
            // An unknown part length makes every following chapter offset unreliable.
            if (durations.some(duration => !Number.isFinite(duration) || duration < 0)) return null;
            const offsets = [];
            let totalSeconds = 0;
            for (const duration of durations) {
                offsets.push(totalSeconds);
                totalSeconds += duration;
            }
            const totalMilliseconds = Math.round(totalSeconds * 1000);
            if (!Number.isSafeInteger(totalMilliseconds) || totalMilliseconds <= 0) return null;

            const entries = [];
            for (const chapter of metadata.chapters) {
                if (!chapter) continue;
                const spine = Number(chapter.spine);
                const offset = Number(chapter.offset);
                if (!Number.isInteger(spine) || spine < 0 || spine >= durations.length ||
                    !Number.isFinite(offset) || offset < 0 || offset > durations[spine]) continue;
                const start = Math.round((offsets[spine] + offset) * 1000);
                if (!Number.isSafeInteger(start) || start < 0 || start >= totalMilliseconds) continue;
                const title = String(chapter.title || 'Chapter').replace(/[\r\n]+/g, ' ');
                entries.push({ title, start });
            }
            entries.sort((left, right) => left.start - right.start);

            const chapters = [];
            for (const entry of entries) {
                const previous = chapters[chapters.length - 1];
                // The same chapter may continue across several source MP3 parts.
                if (previous && (previous.title === entry.title || previous.start === entry.start)) continue;
                chapters.push(entry);
            }
            if (!chapters.length) return null;

            let toc = ';FFMETADATA1\n';
            for (let index = 0; index < chapters.length; index++) {
                const chapter = chapters[index];
                const end = index + 1 < chapters.length ? chapters[index + 1].start : totalMilliseconds;
                if (end <= chapter.start) continue;
                const title = chapter.title.replace(/([\\#;=])/g, '\\$1');
                toc += `\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=${chapter.start}\nEND=${end}\ntitle=${title}\n`;
            }
            return toc;
        }

        async function fetchBlob(url, label, { timeoutMs = 120000, signal: externalSignal, optional = false } = {}) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const onAbort = () => controller.abort(externalSignal.reason);
            if (externalSignal) {
                if (externalSignal.aborted) onAbort();
                else externalSignal.addEventListener('abort', onAbort, { once: true });
            }
            try {
                const response = await fetch(url, { signal: controller.signal });
                if (optional && !response.ok) {
                    appendExportMessage(`Skipped ${label}: HTTP ${response.status}.`);
                    return null;
                }
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const blob = await response.blob();
                if (!blob.size && !optional) throw new Error('the response was empty');
                return blob;
            } catch (error) {
                if (externalSignal?.aborted) throw new Error(`${label}: export cancelled`);
                throw new Error(`${label}: ${controller.signal.aborted ? 'download timed out' : error.message}`);
            } finally {
                clearTimeout(timer);
                if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
            }
        }

        async function fetchAudio(part, label, signal) {
            const blob = await fetchBlob(part.url, label, { signal });
            if (/^(text\/|application\/(json|xml|xhtml\+xml))/i.test(blob.type)) {
                throw new Error(`${label}: the server returned ${blob.type} instead of audio.`);
            }
            return blob;
        }

        async function runFFmpegStep(action, label, timeoutMs, worker, signal) {
            signal?.throwIfAborted();
            let timer, onAbort, onWorkerError;
            const failed = new Promise((_, reject) => {
                onAbort = () => reject(signal.reason);
                onWorkerError = event => reject(new Error(event.message || 'FFmpeg worker failed.'));
                signal?.addEventListener('abort', onAbort, { once: true });
                worker?.addEventListener('error', onWorkerError);
                worker?.addEventListener('messageerror', onWorkerError);
                timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs / 1000} seconds.`)), timeoutMs);
            });
            try {
                return await Promise.race([Promise.resolve().then(action), failed]);
            } catch (error) {
                signal?.throwIfAborted();
                throw new Error(`${label}: ${error?.message || error}`);
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                worker?.removeEventListener('error', onWorkerError);
                worker?.removeEventListener('messageerror', onWorkerError);
            }
        }

        // Only one export runs at a time. Each processor owns its worker and log.
        async function openFFmpeg(signal) {
            signal?.throwIfAborted();
            if (typeof window.createFFmpeg !== 'function') {
                appendExportMessage('Downloading FFmpeg.wasm (about 50 MB)...');
                await addFFmpegJs();
            }
            signal?.throwIfAborted();
            const creation = Promise.resolve().then(() => window.createFFmpeg());
            let instance;
            try {
                instance = await runFFmpegStep(() => creation, 'Initializing FFmpeg', 120000, null, signal);
            } catch (error) {
                // A late factory result still owns a worker after a timeout.
                creation.then(late => late?.worker?.terminate()).catch(() => {});
                throw error;
            }
            const logs = [];
            const dispose = () => instance?.worker?.terminate();
            try {
                for (const method of ['writeFileFromUrl', 'readFileToUrl', 'exec', 'setProgress', 'setLogger']) {
                    if (typeof instance?.[method] !== 'function') throw new Error(`FFmpeg is missing ${method}().`);
                }
                instance.setLogger(log => {
                    logs.push(String(log?.message ?? log));
                    if (logs.length > 12) logs.shift();
                });
            } catch (error) {
                dispose();
                throw error;
            }

            const step = (action, label, timeout = 120000) =>
                runFFmpegStep(action, label, timeout, instance.worker, signal);

            async function write(name, blob) {
                const url = URL.createObjectURL(blob);
                try {
                    await step(() => instance.writeFileFromUrl(name, url), 'Loading ' + name);
                } finally {
                    URL.revokeObjectURL(url);
                }
            }

            async function read(name) {
                const label = 'Reading ' + name;
                const url = await step(() => instance.readFileToUrl(name), label);
                if (typeof url !== 'string' || !url.startsWith('blob:')) throw new Error(label + ': invalid output URL.');
                try {
                    const blob = await fetchBlob(url, label, { signal });
                    return blob.type === 'audio/mpeg' ? blob : blob.slice(0, blob.size, 'audio/mpeg');
                } finally {
                    URL.revokeObjectURL(url);
                }
            }

            async function execute(args, label) {
                const line = appendExportMessage(label + '...');
                let updated = 0;
                instance.setProgress(progress => {
                    const now = Date.now();
                    if (now - updated < 5000) return;
                    const minutes = Number(progress?.time) / 60000000;
                    if (!Number.isFinite(minutes) || minutes < 0) return;
                    updated = now;
                    line.textContent = `${label}: ${minutes.toFixed(1)} audio minutes processed.`;
                });
                const command = ['-hide_banner', '-loglevel', 'warning', ...args];
                try {
                    const code = await step(() => instance.exec(command), label, 600000);
                    if (typeof code === 'number' && code !== 0) throw new Error(`${label}: FFmpeg exited with ${code}.`);
                } catch (error) {
                    signal?.throwIfAborted();
                    if (!logs.length) throw error;
                    throw new Error(`${error.message}\nFFmpeg log:\n${logs.join('\n')}`);
                }
            }
            return { write, read, execute, dispose };
        }

        async function getMp3CoverExtension(blob) {
            const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
            if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'jpg';
            const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
            if (header.length >= pngSignature.length && pngSignature.every((value, index) => header[index] === value)) return 'png';
            return null;
        }

        async function mergeMp3(urls, metadata) {
            const processor = await openFFmpeg();
            try {
                const files = [];
                const progress = appendExportMessage(`Preparing ${urls.length} MP3 parts...`);
                for (const [index, part] of urls.entries()) {
                    const filename = `${index + 1}.mp3`;
                    await processor.write(filename, await fetchAudio(part, 'MP3 part ' + (index + 1)));
                    files.push(`file '${filename}'`);
                    progress.textContent = `MP3 parts downloaded: ${index + 1}/${urls.length}`;
                }
                await processor.write('files.txt', new Blob([files.join('\n') + '\n']));
                const toc = generateTOCFFmpeg(metadata);
                if (toc) await processor.write('chapters.txt', new Blob([toc]));
                else appendExportMessage('No valid chapter markers. Creating a complete MP3.');

                let coverName, cover;
                const coverUrl = getCoverUrl();
                if (coverUrl) {
                    try {
                        cover = await fetchBlob(coverUrl, 'Cover image', { timeoutMs: 30000 });
                        const extension = await getMp3CoverExtension(cover);
                        if (extension) coverName = 'cover.' + extension;
                        else appendExportMessage('Cover image skipped: MP3 artwork must be JPEG or PNG.');
                    } catch (error) {
                        appendExportMessage('Cover image skipped: ' + error.message);
                    }
                }
                if (coverName) await processor.write(coverName, cover);

                const args = ['-y', '-f', 'concat', '-safe', '0', '-i', 'files.txt'];
                if (toc) args.push('-f', 'ffmetadata', '-i', 'chapters.txt');
                if (coverName) args.push('-i', coverName);
                const tocInput = toc ? '1' : '-1';
                args.push('-map', '0:a:0', '-c:a', 'copy', '-map_metadata', tocInput, '-map_chapters', tocInput);
                args.push(
                    '-metadata', `title=${metadata.title || 'Audiobook'}`,
                    '-metadata', `album=${metadata.title || 'Audiobook'}`,
                    '-metadata', `artist=${getAuthorString(metadata)}`
                );
                if (coverName) {
                    args.push(
                        '-map', `${toc ? 2 : 1}:v:0`, '-c:v', 'copy', '-disposition:v:0', 'attached_pic',
                        '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)'
                    );
                }
                args.push('-id3v2_version', '3', '-f', 'mp3', 'out.mp3');
                await processor.execute(args, 'Merging MP3');
                return await processor.read('out.mp3');
            } finally {
                processor.dispose();
            }
        }

        function hasWorkingUrl(u){
            return /\?.+=/.test(u.url);
        }
        async function ensurePlayerUrls() {
            mergePerformanceMediaUrls();
            const urls = getUrls();
            let missing = urls.filter(function(u){ return !hasWorkingUrl(u); });
            if (!missing.length) return urls;
            let spool = BIF.objects && BIF.objects.spool;
            let compass = BIF.objects && BIF.objects.compass;
            if (!spool || !compass || typeof compass.at !== "function") return urls;
            let origFloc = spool.focus ? spool.focus.floc : 0;
            const sweep = appendExportMessage('Gathering audio...');
            try {
                for (let i = 0; i < missing.length; i++) {
                    let u = missing[i];
                    sweep.textContent = 'Gathering audio part ' + (u.index + 1) + ' of ' + urls.length + '…';
                    try {
                        let fracUsed = (u.index === urls.length - 1) ? (0.25 + Math.random() * 0.5) : (0.01 + Math.random() * 0.98); let place = compass.at({ floc: u.index + fracUsed });
                        if (place && typeof place.seek === "function") place.seek();
                    } catch (e) {}
                    let waited = 0;
                    while (waited < 2000) {
                        mergePerformanceMediaUrls();
                        if (hasWorkingUrl(getUrls().filter(function(x){ return x.index === u.index; })[0] || u)) break;
                        await new Promise(function(r){ setTimeout(r, 100); });
                        waited += 100;
                    }
                    if (i < missing.length - 1) {
                        await new Promise(function(r){ setTimeout(r, 400 + Math.random() * 1200); });
                    }
                }
                let settled = 0;
                while (settled < 20000) {
                    mergePerformanceMediaUrls();
                    if (!getUrls().filter(function(x){ return !hasWorkingUrl(x); }).length) break;
                    await new Promise(function(r){ setTimeout(r, 500); });
                    settled += 500;
                }
            } finally {
                try {
                    let back = compass.at({ floc: origFloc });
                    if (back && typeof back.seek === "function") back.seek();
                } catch (e) {}
                sweep.textContent = 'Gathering audio complete.';
            }
            mergePerformanceMediaUrls();
            return getUrls();
        }

        function buildChapterPlan(metadata) {
            const continuationTolerance = 0.001; // Seconds; only used to recognize continuation markers.
            function numeric(value, label) {
                if (typeof value === 'string') {
                    const text = value.trim();
                    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
                        throw new Error(label + ' must be a valid number and cannot be blank.');
                    }
                    value = Number(text);
                }
                if (typeof value !== 'number' || !Number.isFinite(value)) {
                    throw new Error(label + ' must be a finite number.');
                }
                return value;
            }
            if (!metadata || typeof metadata !== 'object' || !Array.isArray(metadata.spine) || !metadata.spine.length) {
                throw new Error('Missing audio file list metadata.spine. Cannot split chapters.');
            }
            if (!Array.isArray(metadata.chapters) || !metadata.chapters.length) {
                throw new Error('Missing chapter list metadata.chapters. Cannot split chapters.');
            }

            const spineDurations = [];
            const spineStarts = [];
            let duration = 0;
            for (let index = 0; index < metadata.spine.length; index++) {
                const length = numeric(metadata.spine[index]?.duration, `Duration of audio file ${index + 1}`);
                if (length <= 0) throw new Error(`The duration of audio file ${index + 1} must be greater than 0.`);
                const next = duration + length;
                if (!Number.isFinite(next) || next <= duration) {
                    throw new Error(`The duration of audio file ${index + 1} cannot be added accurately to the timeline. Cannot split chapters reliably.`);
                }
                spineStarts.push(duration);
                spineDurations.push(length);
                duration = next;
            }

            function isContinuation(previous, current) {
                return previous && current.title === previous.title &&
                    current.spine === previous.spine + 1 && current.offset <= continuationTolerance;
            }

            const bookTitle = typeof metadata.title === 'string' ? metadata.title.trim() : '';
            const starts = [];
            for (let index = 0; index < metadata.chapters.length; index++) {
                const entry = metadata.chapters[index];
                const label = `Chapter entry ${index + 1}`;
                if (!entry || typeof entry !== 'object' || typeof entry.title !== 'string' || !entry.title.trim()) {
                    throw new Error(label + ' is missing a valid title.');
                }
                const title = entry.title.trim();
                const spine = numeric(entry.spine, label + ' spine');
                if (!Number.isSafeInteger(spine) || spine < 0 || spine >= spineDurations.length) {
                    throw new Error(`${label} (${title}) has an out-of-range spine index: ${spine}.`);
                }
                const offset = numeric(entry.offset, label + ' offset');
                if (offset < 0 || offset > spineDurations[spine]) {
                    throw new Error(`${label} (${title}) must have an offset between 0 and ${spineDurations[spine]} seconds.`);
                }
                const start = spineStarts[spine] + offset;
                if (!Number.isFinite(start) || start >= duration) {
                    throw new Error(`${label} (${title}) starts at or beyond the end of the book and has no audio to export.`);
                }
                const current = { title, spine, offset, start };
                const previous = starts[starts.length - 1];
                if (previous && (spine < previous.spine || start < previous.start)) {
                    throw new Error(`${label} (${title}) moves backward in time. Check the chapter order, spine, and offset.`);
                }
                if (previous && start === previous.start) {
                    // Several TOC labels can share one cut. Prefer the last label
                    // unless the book title or a continuation would hide a chapter.
                    if (previous.title !== bookTitle &&
                        (title === bookTitle || isContinuation(starts[starts.length - 2], current))) {
                        current.title = previous.title;
                    }
                    starts[starts.length - 1] = current;
                } else {
                    starts.push(current);
                }
            }

            // Compare adjacent source positions even across multiple continuations.
            const markers = starts.filter((marker, i) => !isContinuation(starts[i - 1], marker));
            const mergedMarkers = metadata.chapters.length - starts.length;
            if (markers[0].start > 0) {
                markers.unshift({ title: 'Opening', spine: 0, offset: 0, start: 0 });
            }
            const bookEnd = {
                spine: spineDurations.length - 1,
                offset: spineDurations[spineDurations.length - 1],
                start: duration,
            };
            const chapters = markers.map((marker, index) => {
                const next = markers[index + 1] || bookEnd;
                if (next.start <= marker.start) {
                    throw new Error(`Chapter ${index + 1} (${marker.title}) has no valid duration.`);
                }
                const segments = [];
                for (let spine = marker.spine; spine <= next.spine; spine++) {
                    // Keep exact source-local boundaries, rather than subtracting large global times.
                    const start = spine === marker.spine ? marker.offset : 0;
                    const end = spine === next.spine ? next.offset : spineDurations[spine];
                    if (end > start) segments.push({ spine, start, end });
                }
                if (!segments.length) throw new Error(`Chapter ${index + 1} (${marker.title}) has no audio segments to export.`);
                return {
                    number: index + 1,
                    title: marker.title,
                    start: marker.start,
                    end: next.start,
                    duration: next.start - marker.start,
                    segments,
                };
            });
            return { duration, chapters, spineStarts, mergedMarkers };
        }

        // Chapter segments are contiguous and ordered by buildChapterPlan.
        // Only the last source of a batch can be needed by the following batch.
        function chapterBatches(urls, chapters) {
            const groups = [];
            for (const chapter of chapters) {
                const first = chapter.segments[0].spine;
                const last = chapter.segments[chapter.segments.length - 1].spine;
                let group = groups[groups.length - 1];
                if (!group || group.first !== first) {
                    group = { first, last, chapters: [] };
                    groups.push(group);
                }
                group.last = last;
                group.chapters.push(chapter);
            }

            function bytes(first, last) {
                let sum = 0;
                for (let i = first; i <= last; i++) {
                    const size = Number(urls[i].size);
                    if (!Number.isSafeInteger(size) || size <= 0) return Infinity;
                    sum += size;
                }
                return sum;
            }

            const batches = [];
            for (const group of groups) {
                const batch = batches[batches.length - 1];
                if (batch && group.last - batch.first < MAX_BATCH_PARTS &&
                    batch.count + group.chapters.length <= MAX_BATCH_CHAPTERS) {
                    const combined = batch.bytes + bytes(batch.last + 1, group.last);
                    if (combined <= MAX_BATCH_BYTES) {
                        batch.last = group.last;
                        batch.bytes = combined;
                        batch.count += group.chapters.length;
                        batch.groups.push(group);
                        continue;
                    }
                }
                batches.push({
                    first: group.first, last: group.last, groups: [group],
                    count: group.chapters.length, bytes: bytes(group.first, group.last),
                });
            }
            return batches;
        }

        async function* createChapterAudioEntries(urls, metadata, plan, signal) {
            const { chapters, spineStarts } = plan;
            const batches = chapterBatches(urls, chapters);
            const artist = getAuthorString(metadata);
            const progress = appendExportMessage('Preparing chapter audio...');
            let boundary = null;
            for (const [index, batch] of batches.entries()) {
                signal.throwIfAborted();
                const processor = await openFFmpeg(signal);
                try {
                    for (let spine = batch.first; spine <= batch.last; spine++) {
                        signal.throwIfAborted();
                        progress.textContent = `Loading audio part ${spine + 1} of ${urls.length}...`;
                        const blob = boundary || await fetchAudio(urls[spine], 'MP3 part ' + (spine + 1), signal);
                        boundary = spine === batch.last && batches[index + 1]?.first === spine ? blob : null;
                        await processor.write(`source-${spine + 1}.mp3`, blob);
                    }

                    // Share the worker and source files, but keep each group's own
                    // concat timeline. MP3 padding can otherwise leak across cuts.
                    const args = ['-y', '-abort_on', 'empty_output_stream'];
                    const outputs = [];
                    for (const [input, group] of batch.groups.entries()) {
                        const lines = ['ffconcat version 1.0'];
                        for (let i = group.first; i <= group.last; i++) {
                            lines.push(`file 'source-${i + 1}.mp3'`, `duration ${Number(metadata.spine[i].duration).toFixed(6)}`);
                        }
                        const list = `input-${input}.ffconcat`;
                        await processor.write(list, new Blob([lines.join('\n') + '\n']));
                        args.push('-f', 'concat', '-safe', '0', '-i', list);
                        for (const chapter of group.chapters) {
                            const start = chapter.start - spineStarts[group.first];
                            if (!Number.isFinite(start) || start < -0.000001 || !(chapter.duration > 0)) {
                                throw new Error(`Chapter ${chapter.number} has invalid start/end times.`);
                            }
                            outputs.push(
                                '-ss', Math.max(0, start).toFixed(6), '-t', chapter.duration.toFixed(6),
                                '-map', `${input}:a:0`, '-c:a', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
                                '-metadata', `title=${chapter.title}`, '-metadata', `album=${metadata.title || 'Audiobook'}`,
                                '-metadata', `artist=${artist}`, '-metadata', `track=${chapter.number}/${chapters.length}`,
                                '-id3v2_version', '3', '-f', 'mp3', `chapter-${chapter.number}.mp3`
                            );
                        }
                    }
                    await processor.execute(args.concat(outputs), `Splitting batch ${index + 1} of ${batches.length}`);
                    for (const group of batch.groups) {
                        for (const chapter of group.chapters) {
                            signal.throwIfAborted();
                            const input = await processor.read(`chapter-${chapter.number}.mp3`);
                            progress.textContent = `Chapter ${chapter.number} of ${chapters.length} ready: ${chapter.title}`;
                            yield { name: chapter.filename, input };
                        }
                    }
                } finally {
                    processor.dispose();
                }
            }
        }

        function exportAudio(mode) {
            const labels = { mp3: 'Merge MP3', zip: 'Original files ZIP', chapters: 'Split audio into chapters' };
            return runExport(labels[mode], async () => {
                const metadata = getMetadata();
                const split = mode === 'chapters';
                const plan = split ? buildChapterPlan(metadata) : null;
                const extension = mode === 'mp3' ? 'mp3' : 'zip';
                const suffix = split ? ' - Chapters.zip' : '.' + extension;
                const filename = cleanName(metadata.title, 'Audiobook', split ? 220 : 240 - suffix.length) + suffix;
                const handle = await chooseExportHandle(filename, extension);
                const parts = await ensurePlayerUrls();
                if (!parts.length) throw new Error('No audio is available to export.');
                const urls = split ? orderChapterSourceUrls(parts, metadata) : parts;
                const missing = urls.filter(part => !hasWorkingUrl(part));
                if (missing.length) throw new Error('Missing audio for parts ' + missing.map(part => part.fileNumber).join(', ') + '.');

                if (mode === 'mp3') {
                    const audio = await mergeMp3(urls, metadata);
                    await saveExportBlob(audio, filename, handle);
                    return;
                }

                const names = makeAudioNames(split ? plan.chapters : urls, metadata.title, split);
                const extras = await createMetadata(metadata);
                const list = {
                    name: split ? 'chapters.txt' : 'files.txt',
                    input: names.join('\n') + '\n',
                };
                if (split) {
                    plan.chapters.forEach((chapter, index) => { chapter.filename = names[index]; });
                    if (plan.mergedMarkers) {
                        appendExportMessage(`Extra markers merged at identical start times: ${plan.mergedMarkers}. Original entries are in metadata/metadata.json.`);
                    }
                    appendExportMessage(`${urls.length} source files, ${names.length} chapters. Cuts are aligned to MP3 frames.`);
                    extras.push({
                        name: 'metadata/split-plan.json',
                        input: JSON.stringify({
                            version: EXPORT_VERSION,
                            sourceMetadata: 'metadata/metadata.json',
                            timeUnit: 'seconds',
                            audioMode: 'MP3 stream copy; cuts are aligned to audio frames',
                            sourceFiles: metadata.spine.length,
                            duration: plan.duration,
                            chapters: plan.chapters,
                        }, null, 2),
                    }, list);
                } else {
                    extras.unshift(list);
                }

                async function* entries(signal) {
                    if (split) {
                        yield* createChapterAudioEntries(urls, metadata, plan, signal);
                    } else {
                        const line = appendExportMessage('Archiving original audio...');
                        for (const [index, part] of urls.entries()) {
                            signal.throwIfAborted();
                            const name = names[index];
                            yield { name, input: await fetchAudio(part, name, signal) };
                            line.textContent = `Archived ${index + 1}/${urls.length}: ${name}`;
                        }
                    }
                    yield* extras;
                }

                await saveZip(entries, names.concat(extras.map(file => file.name)), handle, filename);
                appendExportMessage(`Verified all ${names.length} MP3 files.`);
            });
        }

        function bifFoundAudiobook() {
            libreShadowHost = document.createElement('div');
            libreShadowHost.style.display = 'contents';
            libreShadowRoot = libreShadowHost.attachShadow({ mode: 'closed' });
            const style = document.createElement('style');
            style.textContent = CSS;
            libreShadowRoot.appendChild(style);
            buildAudioUi();
        }

        // EPUB
        const bookNav = `
            <div style="text-align: center; width: 100%;">
               <a class="pLink" id="download"> <h1> Download EPUB </h1> </a>
            </div>
        `;
        const pages = Object.create(null);
        if (!isAudio) {
            window.pages = pages;
            const originalBind = Function.prototype.bind;
            Function.prototype.bind = function(...args) {
                const boundFn = originalBind.apply(this, args);

                // Store bound arguments (excluding `this`) for potential decryption function
                boundFn.__boundArgs = args.slice(1);

                // Also store the original function for debugging
                boundFn.__originalFunction = this;

                // If this looks like a decryption function, store it globally
                if (this.toString().includes('decryption') ||
                    args.some(arg => typeof arg === 'function' && arg.toString().includes('decryption'))) {
                    window.__libregrab_decryption_fn = args.find(arg => typeof arg === 'function');
                }

                return boundFn;
            };
        }

        function getBookComponents() {
            return BIF.objects.reader._.context.spine._.components.filter(page => page.block?.behavior !== 'hidden');
        }

        async function waitForChapters(components) {
            const pending = new Set(components.filter(page => pages[page.id] == null));
            const progress = appendExportMessage('Gathering chapters...');
            for (const page of pending) page._loadContent({ callback: () => {} });
            let lastProgress = Date.now();
            while (pending.size) {
                const previousSize = pending.size;
                for (const page of pending) {
                    if (pages[page.id] != null) pending.delete(page);
                }
                if (pending.size !== previousSize) {
                    lastProgress = Date.now();
                    progress.textContent = `Gathering chapters: ${components.length - pending.size}/${components.length}`;
                } else if (Date.now() - lastProgress > 120000) {
                    throw new Error(`No chapter loaded for 120 seconds. ${pending.size} chapters are still missing.`);
                }
                if (pending.size) await new Promise(resolve => setTimeout(resolve, 100));
            }
            progress.textContent = `Gathered ${components.length} chapters.`;
        }

        const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n';
        const OPF = 'http://www.idpf.org/2007/opf';
        const DC = 'http://purl.org/dc/elements/1.1/';
        const NCX = 'http://www.daisy.org/z3986/2005/ncx/';
        const XLINK = 'http://www.w3.org/1999/xlink';
        const MIME_TYPES = {
            jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
            bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4',
            mp3: 'audio/mpeg', pdf: 'application/pdf', txt: 'text/plain', html: 'text/html',
            css: 'text/css', json: 'application/json', ttf: 'font/ttf', otf: 'font/otf',
            woff: 'font/woff', woff2: 'font/woff2',
        };

        function leafName(path) {
            const leaf = path.slice(path.lastIndexOf('/') + 1);
            try { return decodeURIComponent(leaf).replace(/[\\/\u0000-\u001f]/g, '_'); }
            catch (_) { return leaf; }
        }

        function uniqueName(used, name) {
            let candidate = name;
            const dot = name.lastIndexOf('.');
            const stem = dot > 0 ? name.slice(0, dot) : name;
            const ext = dot > 0 ? name.slice(dot) : '';
            for (let i = 2; used.has(candidate); i++) candidate = `${stem}-${i}${ext}`;
            used.add(candidate);
            return candidate;
        }

        function createBookContent(components) {
            const parser = new DOMParser();
            const serializer = new XMLSerializer();
            const assets = new Map();
            const filenames = new Set(['content.opf', 'toc.ncx']);
            const ids = new Set(['ncx', 'pub-identifier', 'meta-identifier', 'pub-title']);
            const chapters = components.map(({ id, meta }, index) => {
                const path = new URL(meta.path || id, location.origin + '/');
                const name = uniqueName(filenames, leafName(path.pathname) || `chapter-${index + 1}.xhtml`);
                return {
                    id: uniqueName(ids, String(meta.id || `chapter-${index + 1}`)),
                    name, href: encodeURIComponent(name), base: path.href,
                };
            });

            function reference(raw, base) {
                if (!raw || /^(?:data:|#)/i.test(raw)) return raw;
                const url = new URL(raw, base);
                if (!['https:', 'http:', 'blob:'].includes(url.protocol)) return raw;
                const hash = url.hash;
                url.hash = '';
                let asset = assets.get(url.href);
                if (!asset) {
                    const index = assets.size + 1;
                    const name = uniqueName(filenames, leafName(url.pathname) || 'asset-' + index);
                    const type = MIME_TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
                    asset = { url: url.href, name, href: encodeURIComponent(name), type, id: uniqueName(ids, 'asset-' + index) };
                    assets.set(url.href, asset);
                }
                return asset.href + hash;
            }

            const documents = components.map((component, index) => {
                const chapter = chapters[index];
                const frame = component.sheetBox?.querySelector('iframe');
                const base = /^https?:/i.test(frame?.src || '') ? frame.src : chapter.base;
                // HTML parsing already normalizes tag names. Replacing every node
                // would also destroy the namespaces of inline SVG and MathML.
                const doc = parser.parseFromString('<!DOCTYPE html><html>' + pages[component.id] + '</html>', 'text/html');
                doc.documentElement.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:epub', 'http://www.idpf.org/2007/ops');
                doc.body.id = chapter.id;
                if (!doc.head.querySelector('title')) doc.title = BIF.map.title.main;

                for (const element of doc.querySelectorAll('img, image')) {
                    for (const attr of ['src', 'href']) {
                        const value = element.getAttribute(attr);
                        if (value) element.setAttribute(attr, reference(value, base));
                    }
                    const xlink = element.getAttributeNS(XLINK, 'href');
                    if (xlink) element.setAttributeNS(XLINK, 'xlink:href', reference(xlink, base));
                }

                const styles = new Set();
                for (const link of doc.head.querySelectorAll('link[rel~="stylesheet"][href]')) {
                    const href = reference(link.getAttribute('href'), base);
                    if (styles.has(href)) link.remove();
                    else {
                        link.setAttribute('href', href);
                        styles.add(href);
                    }
                }
                const links = frame?.contentDocument?.querySelectorAll('link[rel~="stylesheet"][href]') || [];
                for (const link of links) {
                    const href = reference(link.href, base);
                    if (styles.has(href)) continue;
                    styles.add(href);
                    const style = doc.createElement('link');
                    style.setAttribute('rel', 'stylesheet');
                    style.setAttribute('type', 'text/css');
                    style.setAttribute('href', href);
                    doc.head.appendChild(style);
                }
                return { name: 'OEBPS/' + chapter.name, input: XML_HEADER + serializer.serializeToString(doc) };
            });
            return { documents, chapters, assets: [...assets.values()] };
        }

        function addXml(parent, tag, attributes = {}, text) {
            const ns = tag.startsWith('dc:') ? DC : parent.namespaceURI;
            const child = parent.ownerDocument.createElementNS(ns, tag);
            for (const [key, value] of Object.entries(attributes)) child.setAttribute(key, value);
            if (text != null) child.textContent = text;
            parent.appendChild(child);
            return child;
        }

        function xmlEntry(name, doc) {
            return { name: 'OEBPS/' + name, input: XML_HEADER + new XMLSerializer().serializeToString(doc) };
        }

        function makePackage(chapters, assets) {
            const { map } = BIF;
            const doc = document.implementation.createDocument(OPF, 'package', null);
            const root = doc.documentElement;
            root.setAttribute('version', '2.0');
            root.setAttribute('unique-identifier', 'pub-identifier');
            root.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:lang', map.language?.[0] || 'en');
            root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:dc', DC);
            const metadata = addXml(root, 'metadata');
            addXml(metadata, 'dc:identifier', { id: 'pub-identifier' }, map['-odread-buid']);
            addXml(metadata, 'dc:language', {}, map.language?.[0] || 'en');
            addXml(metadata, 'dc:title', { id: 'pub-title' }, map.title.main);
            if (map.creator?.length) addXml(metadata, 'dc:creator', {}, map.creator[0].name);
            if (map.description?.full) {
                const description = new DOMParser().parseFromString(map.description.full, 'text/html');
                addXml(metadata, 'dc:description', {}, description.body.textContent);
            }

            const manifest = addXml(root, 'manifest');
            const spine = addXml(root, 'spine', { toc: 'ncx' });
            addXml(manifest, 'item', { id: 'ncx', href: 'toc.ncx', 'media-type': 'application/x-dtbncx+xml' });
            for (const { id, href } of chapters) {
                addXml(manifest, 'item', { id, href, 'media-type': 'application/xhtml+xml' });
                addXml(spine, 'itemref', { idref: id, linear: 'yes' });
            }
            for (const { id, href, type } of assets) {
                addXml(manifest, 'item', { id, href, 'media-type': type });
            }
            return xmlEntry('content.opf', doc);
        }

        function makeToc(chapters) {
            const doc = document.implementation.createDocument(NCX, 'ncx', null);
            const root = doc.documentElement;
            root.setAttribute('version', '2005-1');
            addXml(addXml(root, 'head'), 'meta', { name: 'dtb:uid', content: BIF.map['-odread-buid'] });
            addXml(addXml(root, 'docTitle'), 'text', {}, BIF.map.title.main);
            const nav = addXml(root, 'navMap');
            chapters.forEach(({ id, href }, index) => {
                const point = addXml(nav, 'navPoint', { id, playOrder: index + 1 });
                addXml(addXml(point, 'navLabel'), 'text', {}, BIF.map.title.main);
                addXml(point, 'content', { src: href });
            });
            return xmlEntry('toc.ncx', doc);
        }

        function downloadEPUB() {
            return runExport('Export EPUB', async () => {
                const filename = cleanName(BIF.map.title?.main, 'Book', 235) + '.epub';
                const handle = await chooseExportHandle(filename, 'epub');
                const components = getBookComponents();
                if (!components.length) throw new Error('This book has no visible chapters.');
                await waitForChapters(components);
                const { documents, chapters, assets } = createBookContent(components);
                const files = [
                    { name: 'mimetype', input: 'application/epub+zip' },
                    {
                        name: 'META-INF/container.xml',
                        input: `<?xml version="1.0" encoding="UTF-8"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`,
                    },
                    ...documents,
                ];
                const names = files.map(file => file.name).concat(
                    assets.map(asset => 'OEBPS/' + asset.name), 'OEBPS/content.opf', 'OEBPS/toc.ncx'
                );
                async function* entries(signal) {
                    yield* files;
                    const line = appendExportMessage(`Downloading assets: 0/${assets.length}`);
                    let done = 0;
                    const downloads = mapLimited(assets, ASSET_CONCURRENCY, async asset => {
                        const input = await fetchBlob(asset.url, asset.name, { signal, optional: true });
                        asset.skip = input === null;
                        line.textContent = `Downloading assets: ${++done}/${assets.length}`;
                        return { name: 'OEBPS/' + asset.name, input, skip: asset.skip };
                    });
                    yield* downloads;
                    yield makePackage(chapters, assets.filter(asset => !asset.skip));
                    yield makeToc(chapters);
                }
                await saveZip(entries, names, handle, filename);
            });
        }

        function bifFoundBook() {
            const style = document.createElement('style');
            style.textContent = CSS;
            document.head.appendChild(style);

            if (!window.__bif_cfc1){
                alert("Injection failed! __bif_cfc1 not found");
                return;
            }

            const old_crf1 = window.__bif_cfc1;
            window.__bif_cfc1 = (win, edata)=>{
                // If the bind hook succeeds, then the first element of bound args
                // will be the decryption function. So we just passivly build up an
                // index of the pages!
                if (old_crf1.__boundArgs && old_crf1.__boundArgs[0]) {
                    pages[win.name] = old_crf1.__boundArgs[0](edata);
                } else {
                    console.warn("Bind args not found, trying alternative decryption method");
                    // Try global decryption function if available
                    if (window.__libregrab_decryption_fn) {
                        try {
                            pages[win.name] = window.__libregrab_decryption_fn(edata);
                        } catch (error) {
                            console.error("Global decryption function failed:", error);
                        }
                    }
                    // Final fallback: try to extract decrypted content directly
                    try {
                        pages[win.name] = old_crf1(win, edata);
                    } catch (error) {
                        console.error("Failed to decrypt content:", error);
                        console.log("Attempting raw edata extraction");
                        pages[win.name] = edata; // Sometimes the edata is already decrypted
                    }
                }
                return old_crf1(win, edata);
            };

            const nav = document.createElement('div');
            nav.innerHTML = bookNav;
            nav.querySelector('#download').onclick = downloadEPUB;
            nav.className = 'pNav';
            const pbar = document.querySelector('.nav-progress-bar');
            pbar.insertBefore(nav, pbar.children[1] || null);
            downloadElem = createPanel(document.body);
        }

        // Keep the original UI readiness checks.
        let __pbarCount = -1, __stablePolls = 0;
        let intr = setInterval(()=>{
            try {
                const pbar = document.querySelector(".nav-progress-bar");
                if (window.BIF == undefined || pbar == undefined) { __pbarCount = -1; __stablePolls = 0; return; }
                if (!isAudio) {
                    clearInterval(intr);
                    BIF = window.BIF;
                    bifFoundBook();
                    return;
                }
                const spool = window.BIF.objects && window.BIF.objects.spool;
                const ready = spool && Array.isArray(spool.components) && spool.components.length > 0 &&
                    odreadCmptParams != null;
                if (!ready) { __pbarCount = -1; __stablePolls = 0; return; }
                if (pbar.children.length !== __pbarCount) { __pbarCount = pbar.children.length; __stablePolls = 0; return; }
                if (++__stablePolls < 2) return;
                clearInterval(intr);
                BIF = window.BIF;
                bifFoundAudiobook();
            } catch (e) { __pbarCount = -1; __stablePolls = 0; }
        }, 500);
    }

    function injectPageScript(code) {
        const script = document.createElement('script');
        script.textContent = code;
        (document.documentElement || document.head || document.body).appendChild(script);
        script.remove();
    }

    injectPageScript(`(${mainCode.toString()})();`);

})();
