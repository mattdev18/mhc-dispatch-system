// Protect page: require staff login
verifyAuth(true);

let reportTrucks = [];
let currentFilterDesc = 'Past 7 Days';

// Clock
function updateClock() {
    const el = document.getElementById('clock');
    if (el) el.textContent = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
}
setInterval(updateClock, 1000);
updateClock();

function getTodayString() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function setActiveButton(activeId) {
    ['btnRep7Days', 'btnRepToday', 'btnRep30Days'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.className = (id === activeId) ? 'btn btn-primary' : 'btn btn-outline';
    });
}

// Load Preset: 7days, today, 30days
async function loadPreset(preset) {
    let url = '/api/reports';
    if (preset === '7days') {
        setActiveButton('btnRep7Days');
        currentFilterDesc = 'Past_7_Days';
        url = '/api/reports?days=7';
    } else if (preset === 'today') {
        setActiveButton('btnRepToday');
        currentFilterDesc = 'Today_' + getTodayString();
        url = `/api/reports?date=${encodeURIComponent(getTodayString())}`;
    } else if (preset === '30days') {
        setActiveButton('btnRep30Days');
        currentFilterDesc = 'Past_30_Days';
        url = '/api/reports?days=30';
    }

    await fetchAndDisplay(url, currentFilterDesc);
}

// Load Custom Range
async function loadCustomRange() {
    const start = document.getElementById('filterStartDate').value;
    const end = document.getElementById('filterEndDate').value;

    if (!start || !end) {
        alert('Please select both From and To dates.');
        return;
    }

    if (start > end) {
        alert('From date cannot be after To date.');
        return;
    }

    setActiveButton(null);
    currentFilterDesc = `${start}_to_${end}`;
    const url = `/api/reports?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}`;
    await fetchAndDisplay(url, `Date Range ${start} to ${end}`);
}

async function fetchAndDisplay(url, label) {
    const tbody = document.getElementById('reportTableBody');
    tbody.innerHTML = `<tr><td colspan="15" style="text-align: center; padding: 25px; color: #64748b;">Loading report data (${escapeHtml(label)})...</td></tr>`;

    try {
        const res = await fetch(url);
        const data = await res.json();

        if (!data.success) {
            alert('Failed to load report data: ' + data.error);
            return;
        }

        reportTrucks = data.trucks || [];
        calculateMetrics(reportTrucks);
        renderReportTable(reportTrucks);
    } catch (err) {
        console.error('Error fetching report:', err);
    }
}

// Calculate Average Turnaround Times
function calculateMetrics(trucks) {
    let waitTimes = [];
    let loadTimes = [];
    let turnaroundTimes = [];
    let completedCount = 0;

    trucks.forEach(t => {
        if (t.status === 'Completed' || t.status === 'Departed') {
            completedCount++;
        }

        // Wait Time: Arrival to Called
        if (t.arrival_timestamp && t.called_timestamp) {
            const diff = (new Date(t.called_timestamp) - new Date(t.arrival_timestamp)) / (1000 * 60);
            if (diff >= 0 && diff < 1440) waitTimes.push(diff);
        }

        // Loading Time: Loading to Completed
        if (t.loading_timestamp && t.completed_timestamp) {
            const diff = (new Date(t.completed_timestamp) - new Date(t.loading_timestamp)) / (1000 * 60);
            if (diff >= 0 && diff < 1440) loadTimes.push(diff);
        }

        // Turnaround Time: Arrival to Departed
        if (t.arrival_timestamp && t.departed_timestamp) {
            const diff = (new Date(t.departed_timestamp) - new Date(t.arrival_timestamp)) / (1000 * 60);
            if (diff >= 0 && diff < 1440) turnaroundTimes.push(diff);
        }
    });

    const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;

    const avgWait = avg(waitTimes);
    const avgLoad = avg(loadTimes);
    const avgTurn = avg(turnaroundTimes);

    document.getElementById('repTotal').textContent = trucks.length;
    document.getElementById('repCompleted').textContent = completedCount;
    document.getElementById('repAvgWait').textContent = avgWait !== null ? `${avgWait} mins` : '-- mins';
    document.getElementById('repAvgLoad').textContent = avgLoad !== null ? `${avgLoad} mins` : '-- mins';
    document.getElementById('repAvgTurnaround').textContent = avgTurn !== null ? `${avgTurn} mins` : '-- mins';
    document.getElementById('recordCount').textContent = `${trucks.length} Records Found`;
}

// Render Report Table
function renderReportTable(trucks) {
    const tbody = document.getElementById('reportTableBody');
    const todayStr = getTodayString();

    if (trucks.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="26" style="text-align: center; padding: 35px; color: #64748b;">
                    No records found for the selected period.
                </td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = trucks.map(t => {
        const isToday = (t.date === todayStr);
        const dateBadge = isToday
            ? `<span style="font-size: 11px; padding: 2px 6px; background: #dcfce7; color: #166534; font-weight: 700; border-radius: 4px;">Today</span>`
            : `<span style="font-size: 11px; padding: 2px 6px; background: #f1f5f9; color: #475569; font-weight: 600; border-radius: 4px;">${escapeHtml(t.date || '—')}</span>`;

        const reasonHtml = (t.status === 'Cancelled' && t.cancellation_reason) 
            ? `<br><small style="color: #ef4444; font-size: 10px; display: block; margin-top: 2px;">Reason: ${escapeHtml(t.cancellation_reason)}</small>`
            : '';

        const loadDurInfo = calcLoadingDurationInfo(t);
        const sapDurInfo = calcSapDurationInfo(t.sap_doc_start, t.sap_doc_end);
        const isNonCompliance = isSystemNonComplianceRemark(t.remarks);
        const rowStyle = isNonCompliance ? ' style="background:#fef2f2;color:#dc2626;"' : '';
        const loadDurStyle = isNonCompliance
            ? 'color:#dc2626;font-weight:800;'
            : (loadDurInfo.text
                ? `color:${loadDurInfo.color};font-weight:800;${loadDurInfo.bg ? `background:${loadDurInfo.bg};` : ''}`
                : 'color:#94a3b8;font-weight:600;');
        const sapDurStyle = isNonCompliance
            ? 'color:#dc2626;font-weight:800;'
            : (sapDurInfo.text
                ? `color:${sapDurInfo.color};font-weight:800;${sapDurInfo.bg ? `background:${sapDurInfo.bg};` : ''}`
                : 'color:#94a3b8;font-weight:600;');
        const cTxt = (normal) => isNonCompliance ? 'color:#dc2626;' : normal;

        return `
            <tr${rowStyle}>
                <td><strong>${escapeHtml(t.queue)}</strong></td>
                <td>${dateBadge}</td>
                <td style="font-weight: 700; ${cTxt('color: #0f172a;')}">${escapeHtml(t.truck_number)}</td>
                <td>${escapeHtml(t.driver_name)}</td>
                <td style="${cTxt('color: #0369a1;')} font-weight: 700;">${escapeHtml(t.warehouse_recorder || '—')}</td>
                <td style="${cTxt('color: #7c3aed;')} font-weight: 700;">${escapeHtml(t.sap_manual_dr_recorder || '—')}</td>
                <td>${escapeHtml(t.company || '—')}</td>
                <td>${escapeHtml(t.load_type)}</td>
                <td>${escapeHtml(t.destination)}</td>
                <td><span class="badge badge-waiting">${escapeHtml(t.priority)}</span></td>
                <td>${t.loading_door ? 'Door ' + escapeHtml(t.loading_door) : '—'}</td>
                <td>${escapeHtml(t.arrival_time || '—')}</td>
                <td>${escapeHtml(t.called_time || '—')}</td>
                <td>${escapeHtml(t.loading_time || '—')}</td>
                <td>${escapeHtml(t.completed_time || '—')}</td>
                <td style="${loadDurStyle}">${escapeHtml(loadDurInfo.text || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.doc_transfer_to_sap || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.doc_received_from_warehouse || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.sap_analyst || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.sap_doc_start || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.sap_doc_end || '—')}</td>
                <td style="${sapDurStyle}">${escapeHtml(sapDurInfo.text || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:${isNonCompliance ? '800' : '600'};">${escapeHtml(t.remarks || '—')}</td>
                <td style="${cTxt('color:#60a5fa;')}font-weight:600;">${escapeHtml(t.doc_transfer_to_warehouse || '—')}</td>
                <td>${escapeHtml(t.departed_time || '—')}</td>
                <td><span class="badge badge-${(t.status || '').toLowerCase()}">${escapeHtml(t.status)}</span>${reasonHtml}</td>
            </tr>
        `;
    }).join('');
}

// Helper: convert already-cached navbar MHC logo to raw PNG Uint8Array (0 extra network requests)
// Draws at exact 74x78px with the 360:412 logo centered inside A1:A3 so it renders identically
// across PC Excel, Android/iOS Excel, Google Sheets Mobile, and WPS Office
function getCachedMhcLogoPngBytes() {
    try {
        const img = document.querySelector('img.mhc-logo');
        if (!img || !img.complete || !img.naturalWidth) return null;
        const canvasW = 74;
        const canvasH = 78;
        const logoH = 66;
        const ratio = img.naturalWidth / img.naturalHeight;
        const logoW = Math.round(logoH * ratio);
        const offsetX = Math.max(0, Math.round((canvasW - logoW) / 2));
        const offsetY = Math.max(0, Math.round((canvasH - logoH) / 2));

        const canvas = document.createElement('canvas');
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvasW, canvasH);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, offsetX, offsetY, logoW, logoH);

        const dataUrl = canvas.toDataURL('image/png');
        const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
        const bin = atob(base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { bytes, pxW: canvasW, pxH: canvasH };
    } catch (e) {
        return null;
    }
}

function colIndexToLetter(n) {
    let s = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        s = String.fromCharCode(65 + rem) + s;
        n = Math.floor((n - 1) / 26);
    }
    return s;
}

function escapeXml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

// Pure-JS PKZIP builder (STORE mode, CRC-32, UTF-8 filenames) — 0 external libraries, 0 bandwidth
const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function crc32Bytes(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC32_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZipStore(entries) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBytes = enc.encode(entry.name);
        const dataBytes = (entry.data instanceof Uint8Array) ? entry.data : enc.encode(String(entry.data));
        const crc = crc32Bytes(dataBytes);
        const size = dataBytes.length;

        const lh = new Uint8Array(30 + nameBytes.length);
        const lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034B50, true);
        lv.setUint16(4, 20, true);          // version needed: 2.0
        lv.setUint16(6, 0x0800, true);      // UTF-8 filename flag
        lv.setUint16(8, 0, true);           // method: STORE
        lv.setUint16(10, 0, true);          // mod time
        lv.setUint16(12, 0x5A21, true);     // mod date (2025-01-01)
        lv.setUint32(14, crc, true);
        lv.setUint32(18, size, true);
        lv.setUint32(22, size, true);
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true);
        lh.set(nameBytes, 30);

        parts.push(lh, dataBytes);

        const ch = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(ch.buffer);
        cv.setUint32(0, 0x02014B50, true);
        cv.setUint16(4, 20, true);          // version made by
        cv.setUint16(6, 20, true);          // version needed
        cv.setUint16(8, 0x0800, true);      // UTF-8 flag
        cv.setUint16(10, 0, true);          // STORE
        cv.setUint16(12, 0, true);
        cv.setUint16(14, 0x5A21, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, size, true);
        cv.setUint32(24, size, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint16(30, 0, true);
        cv.setUint16(32, 0, true);
        cv.setUint16(34, 0, true);
        cv.setUint16(36, 0, true);
        cv.setUint32(38, 0, true);
        cv.setUint32(42, offset, true);
        ch.set(nameBytes, 46);
        central.push(ch);

        offset += lh.length + dataBytes.length;
    }

    const cdStart = offset;
    let cdSize = 0;
    for (const ch of central) {
        parts.push(ch);
        cdSize += ch.length;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdStart, true);
    ev.setUint16(20, 0, true);
    parts.push(eocd);

    const totalLen = parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of parts) {
        out.set(p, pos);
        pos += p.length;
    }
    return out;
}

// Build a 100% Native OpenXML (.xlsx) workbook with MHC Logo, Brand Green styling,
// Freeze Panes (Row 5), AutoFilter (A5:Y...), and 3-tier SAP Duration color coding.
// Works natively on PC Excel, Android/iOS Excel, Google Sheets Mobile, WPS Office, and Apple Numbers!
function buildMhcOfficialXlsx(trucks, filterLabel, generatedStr, logoInfo) {
    // 25 columns: WH Recorder & Recorder (Manual DR) side-by-side + SAP Duration (Hrs/Mins)
    // hdrStyle: 5=MHC Brand Green, 6=MHC Clover Green, 7=MHC Forest Green, 8=Purple (Manual DR), 9=Emerald (SAP Dur)
    const cols = [
        { label: 'Queue Number', w: 15, hs: 5 },
        { label: 'Date', w: 13.5, hs: 5 },
        { label: 'Truck / Plate Number', w: 18, hs: 5 },
        { label: 'Driver Name', w: 18.5, hs: 5 },
        { label: 'Warehouse Recorder', w: 17.5, hs: 6 },
        { label: 'Recorder (Manual DR)', w: 18, hs: 8 },
        { label: 'Company / Hauler', w: 18.5, hs: 5 },
        { label: 'Contact Number', w: 16.5, hs: 5 },
        { label: 'Product / Load', w: 16, hs: 5 },
        { label: 'Destination', w: 16.5, hs: 5 },
        { label: 'Reference / FO / SO', w: 17, hs: 5 },
        { label: 'Priority Category', w: 16, hs: 5 },
        { label: 'Loading Door', w: 14, hs: 5 },
        { label: 'Arrival Time', w: 14.5, hs: 7 },
        { label: 'Called Time', w: 14.5, hs: 7 },
        { label: 'Times Called', w: 14, hs: 7 },
        { label: 'Loading Time', w: 14.5, hs: 7 },
        { label: 'Completed Time', w: 15.5, hs: 7 },
        { label: 'Total Loading Time Duration', w: 18, hs: 9 },
        { label: 'Doc Transfer to SAP', w: 16, hs: 6 },
        { label: 'Doc Received from Warehouse', w: 17.5, hs: 6 },
        { label: 'SAP Analyst / OTC', w: 18.5, hs: 6 },
        { label: 'SAP Doc Start', w: 15, hs: 6 },
        { label: 'SAP Doc End', w: 15, hs: 6 },
        { label: 'SAP Duration (Hrs/Mins)', w: 17, hs: 9 },
        { label: 'Remarks', w: 26, hs: 7 }
    ];

    const colLetters = cols.map((_, i) => colIndexToLetter(i + 1));
    const lastCol = colLetters[cols.length - 1];
    const headerRowNum = 5;
    const lastDataRow = headerRowNum + trucks.length;
    const hasLogo = !!(logoInfo && logoInfo.bytes && logoInfo.bytes.length > 0);

    const strCell = (ref, styleId, text) => {
        const clean = escapeXml(text);
        return clean
            ? `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${clean}</t></is></c>`
            : `<c r="${ref}" s="${styleId}"/>`;
    };

    const colsXml = cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.w}" customWidth="1"/>`).join('');

    // Rows 1-3: Branded MHC Header (A1:A3 Logo Box, B1:Y1..B3:Y3 Left-Aligned Green Banner)
    const row1Cells = [
        strCell('A1', 1, hasLogo ? '' : 'MHC'),
        strCell('B1', 2, '  MAY HARVEST CORPORATION'),
        ...colLetters.slice(2).map(l => `<c r="${l}1" s="2"/>`)
    ].join('');

    const row2Cells = [
        `<c r="A2" s="1"/>`,
        strCell('B2', 3, '  Dispatch Queuing System — Official Logistics & SAP Audit Report'),
        ...colLetters.slice(2).map(l => `<c r="${l}2" s="3"/>`)
    ].join('');

    const row3Cells = [
        `<c r="A3" s="1"/>`,
        strCell('B3', 4, `  Filter: ${filterLabel}  |  Generated: ${generatedStr} PHT  |  Total Records: ${trucks.length}`),
        ...colLetters.slice(2).map(l => `<c r="${l}3" s="4"/>`)
    ].join('');

    const row5Cells = cols.map((c, i) => strCell(`${colLetters[i]}5`, c.hs, c.label)).join('');

    const centerCols = new Set([0, 1, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24]);
    const dataRowsXml = trucks.map((t, idx) => {
        const rNum = headerRowNum + 1 + idx;
        const isAlt = (idx % 2 === 1);
        const loadDurInfo = calcLoadingDurationInfo(t);
        const sapDurInfo = calcSapDurationInfo(t.sap_doc_start, t.sap_doc_end);
        const isNonCompliance = isSystemNonComplianceRemark(t.remarks);

        const vals = [
            t.queue || '',
            t.date || '',
            t.truck_number || '',
            t.driver_name || '',
            t.warehouse_recorder || '',
            t.sap_manual_dr_recorder || '',
            t.company || '',
            t.contact || '',
            t.load_type || '',
            t.destination || '',
            t.reference || '',
            t.priority || '',
            t.loading_door ? `Door ${t.loading_door}` : '',
            t.arrival_time || '',
            t.called_time || '',
            t.call_count ? `${t.call_count}x` : '1x',
            t.loading_time || '',
            t.completed_time || '',
            loadDurInfo.text || '',
            t.doc_transfer_to_sap || '',
            t.doc_received_from_warehouse || '',
            t.sap_analyst || '',
            t.sap_doc_start || '',
            t.sap_doc_end || '',
            sapDurInfo.text || '',
            t.remarks || ''
        ];

        const cellsXml = vals.map((val, cIdx) => {
            let sId;
            if (isNonCompliance) {
                // Full-row red highlight (Queue # through Remarks) for non-system compliance records
                if (cIdx === 0 || cIdx === 18 || cIdx === 24) sId = 28;        // Red Bold Center
                else if (cIdx === 2 || cIdx === 4 || cIdx === 5 || cIdx === 25) sId = 29; // Red Bold Left
                else if (centerCols.has(cIdx)) sId = 27;                       // Red Regular Center
                else sId = 26;                                                 // Red Regular Left
            } else if (cIdx === 0) sId = isAlt ? 15 : 14;      // Queue (bold center)
            else if (cIdx === 2) sId = isAlt ? 17 : 16;        // Plate (bold left)
            else if (cIdx === 4) sId = isAlt ? 19 : 18;        // WH Recorder (MHC green bold)
            else if (cIdx === 5) sId = isAlt ? 21 : 20;        // Manual DR Recorder (purple bold)
            else if (cIdx === 18) {                            // Total Loading Time Duration: <=2m purple, >=90m (1h30m) red, normal green
                if (loadDurInfo.mins !== null && loadDurInfo.mins <= 2) sId = 24;
                else if (loadDurInfo.mins !== null && loadDurInfo.mins >= 90) sId = 25;
                else sId = isAlt ? 23 : 22;
            } else if (cIdx === 24) {                          // SAP Duration 3-tier color coding
                if (sapDurInfo.mins !== null && sapDurInfo.mins < 1) sId = 24;
                else if (sapDurInfo.mins !== null && sapDurInfo.mins >= 60) sId = 25;
                else sId = isAlt ? 23 : 22;
            } else if (centerCols.has(cIdx)) {
                sId = isAlt ? 13 : 12;
            } else {
                sId = isAlt ? 11 : 10;
            }
            return strCell(`${colLetters[cIdx]}${rNum}`, sId, val);
        }).join('');

        return `<row r="${rNum}" ht="20" customHeight="1">${cellsXml}</row>`;
    }).join('');

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="12">
    <font><sz val="9"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFDCFCE7"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF14532D"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF15803D"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF5B21B6"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF047857"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FF7C3AED"/><name val="Calibri"/></font>
    <font><b/><sz val="9"/><color rgb="FFDC2626"/><name val="Calibri"/></font>
    <font><sz val="9"/><color rgb="FFDC2626"/><name val="Calibri"/></font>
  </fonts>
  <fills count="12">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF14532D"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF15803D"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF166534"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF0FDF4"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF5B21B6"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF047857"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF5F3FF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="5">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="thin"><color rgb="FFE2E8F0"/></bottom><diagonal/></border>
    <border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>
    <border><left style="thin"><color rgb="FF14532D"/></left><right style="thin"><color rgb="FF14532D"/></right><top style="thin"><color rgb="FF14532D"/></top><bottom style="thin"><color rgb="FF14532D"/></bottom><diagonal/></border>
    <border><left style="thin"><color rgb="FFBBF7D0"/></left><right style="thin"><color rgb="FFBBF7D0"/></right><top style="thin"><color rgb="FFBBF7D0"/></top><bottom style="thin"><color rgb="FFBBF7D0"/></bottom><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="30">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="6" fillId="2" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="4" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="5" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="7" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="5" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="5" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="5" fillId="8" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="5" fillId="9" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="6" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="6" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="7" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="7" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="8" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="8" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="9" fillId="10" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="10" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="11" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="11" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="10" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="10" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">
      <pane ySplit="${headerRowNum}" topLeftCell="A${headerRowNum + 1}" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A${headerRowNum + 1}" sqref="A${headerRowNum + 1}"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${colsXml}</cols>
  <sheetData>
    <row r="1" ht="26" customHeight="1">${row1Cells}</row>
    <row r="2" ht="20" customHeight="1">${row2Cells}</row>
    <row r="3" ht="18" customHeight="1">${row3Cells}</row>
    <row r="4" ht="6" customHeight="1"/>
    <row r="5" ht="34" customHeight="1">${row5Cells}</row>
    ${dataRowsXml}
  </sheetData>
  <autoFilter ref="A${headerRowNum}:${lastCol}${lastDataRow}"/>
  <mergeCells count="4">
    <mergeCell ref="A1:A3"/>
    <mergeCell ref="B1:${lastCol}1"/>
    <mergeCell ref="B2:${lastCol}2"/>
    <mergeCell ref="B3:${lastCol}3"/>
  </mergeCells>
  <pageMargins left="0.25" right="0.25" top="0.35" bottom="0.35" header="0.2" footer="0.2"/>
  <pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>${hasLogo ? '\n  <drawing r:id="rId1"/>' : ''}
</worksheet>`;

    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>${hasLogo ? '\n  <Default Extension="png" ContentType="image/png"/>' : ''}
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${hasLogo ? '\n  <Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : ''}
</Types>`;

    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="MHC Dispatch Report" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

    const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    const entries = [
        { name: '[Content_Types].xml', data: contentTypesXml },
        { name: '_rels/.rels', data: rootRelsXml },
        { name: 'xl/workbook.xml', data: workbookXml },
        { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
        { name: 'xl/styles.xml', data: stylesXml },
        { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
    ];

    if (hasLogo) {
        const cx = Math.round(68 * 9525);
        const cy = Math.round(74 * 9525);
        const sheetRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`;
        const drawingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:oneCellAnchor>
    <xdr:from><xdr:col>0</xdr:col><xdr:colOff>114300</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>38100</xdr:rowOff></xdr:from>
    <xdr:ext cx="${cx}" cy="${cy}"/>
    <xdr:pic>
      <xdr:nvPicPr>
        <xdr:cNvPr id="2" name="MHC Logo"/>
        <xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr>
      </xdr:nvPicPr>
      <xdr:blipFill>
        <a:blip r:embed="rId1"/>
        <a:stretch><a:fillRect/></a:stretch>
      </xdr:blipFill>
      <xdr:spPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      </xdr:spPr>
    </xdr:pic>
    <xdr:clientData/>
  </xdr:oneCellAnchor>
</xdr:wsDr>`;
        const drawingRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;

        entries.push(
            { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: sheetRelsXml },
            { name: 'xl/drawings/drawing1.xml', data: drawingXml },
            { name: 'xl/drawings/_rels/drawing1.xml.rels', data: drawingRelsXml },
            { name: 'xl/media/image1.png', data: logoInfo.bytes }
        );
    }

    return buildZipStore(entries);
}

// ── Export to Native OpenXML Official Report (.xlsx) — Opens on PC Excel, Mobile Excel, Google Sheets & WPS ──
// 100% client-side in RAM — 0 external CDNs, 0 extra Render/Supabase bandwidth
function exportExcel() {
    if (reportTrucks.length === 0) {
        alert('No records available to export.');
        return;
    }

    const logoInfo = getCachedMhcLogoPngBytes();
    const generatedStr = new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const filterLabel = currentFilterDesc.replace(/_/g, ' ');
    const xlsxBytes = buildMhcOfficialXlsx(reportTrucks, filterLabel, generatedStr, logoInfo);

    const blob = new Blob([xlsxBytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `MHC_Official_Dispatch_Report_${currentFilterDesc.replace(/[^a-zA-Z0-9_-]/g, '_')}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Delay revokeObjectURL so Android/iOS mobile DownloadManager finishes reading the Blob cleanly
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Export to Clean CSV with May Harvest Corporation Header (0 extra bandwidth)
function exportCSV() {
    if (reportTrucks.length === 0) {
        alert('No records available to export.');
        return;
    }

    const generatedStr = new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const filterLabel = currentFilterDesc.replace(/_/g, ' ');

    const headers = [
        "Queue Number", "Date", "Truck / Plate Number", "Driver Name",
        "Warehouse Recorder", "Recorder (Manual DR)", "Company / Hauler", "Contact Number",
        "Product / Load", "Destination", "Reference / FO / SO",
        "Priority Category", "Loading Door", "Arrival Time", "Called Time",
        "Times Called", "Loading Time", "Completed Time", "Total Loading Time Duration",
        "Doc Transfer to SAP", "Doc Received from Warehouse",
        "SAP Analyst / OTC", "SAP Doc Start", "SAP Doc End", "SAP Duration (Hrs/Mins)", "Remarks"
    ];

    const rows = reportTrucks.map(t => [
        t.queue, t.date, t.truck_number, t.driver_name,
        t.warehouse_recorder || '', t.sap_manual_dr_recorder || '', t.company || '', t.contact || '',
        t.load_type, t.destination, t.reference || '',
        t.priority, t.loading_door ? `Door ${t.loading_door}` : '',
        t.arrival_time || '', t.called_time || '',
        t.call_count ? `${t.call_count}x` : '1x',
        t.loading_time || '', t.completed_time || '', calcLoadingDurationText(t),
        t.doc_transfer_to_sap || '', t.doc_received_from_warehouse || '',
        t.sap_analyst || '', t.sap_doc_start || '', t.sap_doc_end || '',
        calcSapDurationText(t.sap_doc_start, t.sap_doc_end),
        t.remarks || ''
    ]);

    const escapeCsv = (val) => '"' + String(val ?? '').replace(/"/g, '""') + '"';
    const metaRows = [
        ['MAY HARVEST CORPORATION'],
        ['DISPATCH QUEUING SYSTEM - OFFICIAL REPORT'],
        [`Filter: ${filterLabel} | Generated: ${generatedStr} PHT | Total Records: ${reportTrucks.length}`],
        []
    ];
    const csvContent = [
        ...metaRows.map(r => r.map(escapeCsv).join(',')),
        headers.map(escapeCsv).join(','),
        ...rows.map(r => r.map(escapeCsv).join(','))
    ].join('\r\n');

    const blob = new Blob(["\uFEFF" + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `MHC_Official_Dispatch_Report_${currentFilterDesc}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

function isSystemNonComplianceRemark(remarks) {
    if (!remarks) return false;
    const r = String(remarks).toLowerCase();
    return r.includes('dispatcher / warehouse did not use the system') ||
           r.includes('sap otc did not use the system') ||
           r.includes('warehouse recorder did not use the system') ||
           r.includes('procedural non-compliance') ||
           r.includes('failed to follow step-by-step dispatch workflow');
}

function formatDurationMins(diff) {
    if (diff == null || Number.isNaN(diff) || diff < 0) return '';
    if (diff < 60) {
        return `${diff.toFixed(1)} mins`;
    }
    let hrs = Math.floor(diff / 60);
    let remMins = Math.round(diff % 60);
    if (remMins === 60) {
        hrs += 1;
        remMins = 0;
    }
    const hrLabel = hrs === 1 ? 'hr' : 'hrs';
    if (remMins === 0) return `${hrs} ${hrLabel}`;
    const minLabel = remMins === 1 ? 'min' : 'mins';
    return `${hrs} ${hrLabel} ${remMins} ${minLabel}`;
}

function calcLoadingDurationInfo(t) {
    const empty = { text: '', mins: null, color: '#047857', bg: '' };
    if (!t) return empty;
    let diffMins = null;
    // Prefer exact ISO timestamps when available (accurate even across midnight)
    if (t.loading_timestamp && t.completed_timestamp) {
        const sMs = Date.parse(t.loading_timestamp);
        const eMs = Date.parse(t.completed_timestamp);
        if (!Number.isNaN(sMs) && !Number.isNaN(eMs) && eMs >= sMs) {
            const d = (eMs - sMs) / 60000;
            if (d < 2880) diffMins = d;
        }
    }
    // Fallback to Loading Time -> Completed Time clock strings
    if (diffMins === null && t.loading_time && t.completed_time) {
        const info = calcSapDurationInfo(t.loading_time, t.completed_time);
        if (info.mins !== null) diffMins = info.mins;
    }
    if (diffMins === null) return empty;

    // 3-tier Loading Duration color coding:
    // <= 2 mins (under 1 min up to 2 mins): Purple (suspiciously fast / back-to-back click)
    // >= 90 mins (1 hr 30 mins and up): Red (slow / extended loading)
    // > 2 mins to < 90 mins: Emerald Green (normal loading window)
    let color = '#047857';
    let bg = '';
    if (diffMins <= 2) {
        color = '#7c3aed';
        bg = '#f5f3ff';
    } else if (diffMins >= 90) {
        color = '#dc2626';
        bg = '#fef2f2';
    }
    return { text: formatDurationMins(diffMins), mins: diffMins, color, bg };
}

function calcLoadingDurationText(t) {
    return calcLoadingDurationInfo(t).text;
}

function calcSapDurationInfo(startStr, endStr) {
    if (!startStr || !endStr) return { text: '', mins: null, color: '#047857', bg: '' };
    const parseMins = (s) => {
        const m = String(s).trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
        if (!m) return null;
        let hh = parseInt(m[1], 10);
        const mm = parseInt(m[2], 10);
        const ss = m[3] ? parseInt(m[3], 10) : 0;
        const ampm = m[4] ? m[4].toUpperCase() : null;
        if (ampm === 'PM' && hh < 12) hh += 12;
        if (ampm === 'AM' && hh === 12) hh = 0;
        return hh * 60 + mm + ss / 60;
    };
    const s = parseMins(startStr);
    const e = parseMins(endStr);
    if (s === null || e === null) return { text: '', mins: null, color: '#047857', bg: '' };
    let diff = e - s;
    if (diff < 0) diff += 1440;
    if (diff >= 1440) return { text: '', mins: null, color: '#047857', bg: '' };

    // 3-tier audit color coding:
    // < 1 min: Purple (instant/back-to-back click flag)
    // >= 60 mins (1 hr+): Red (exceeded 1 hour / delayed or forgot Document End)
    // 1 - 59.9 mins: Green (normal processing window)
    let color = '#047857';
    let bg = '';
    if (diff < 1) {
        color = '#7c3aed';
        bg = '#f5f3ff';
    } else if (diff >= 60) {
        color = '#dc2626';
        bg = '#fef2f2';
    }

    let text = '';
    if (diff < 60) {
        text = `${diff.toFixed(1)} mins`;
    } else {
        let hrs = Math.floor(diff / 60);
        let remMins = Math.round(diff % 60);
        if (remMins === 60) {
            hrs += 1;
            remMins = 0;
        }
        const hrLabel = hrs === 1 ? 'hr' : 'hrs';
        if (remMins === 0) {
            text = `${hrs} ${hrLabel}`;
        } else {
            const minLabel = remMins === 1 ? 'min' : 'mins';
            text = `${hrs} ${hrLabel} ${remMins} ${minLabel}`;
        }
    }
    return { text, mins: diff, color, bg };
}

function calcSapDurationText(startStr, endStr) {
    return calcSapDurationInfo(startStr, endStr).text;
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Init with 7 days preset by default!
loadPreset('7days');
