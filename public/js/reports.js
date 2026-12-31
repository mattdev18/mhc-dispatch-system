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
                <td colspan="25" style="text-align: center; padding: 35px; color: #64748b;">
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

        const sapDurInfo = calcSapDurationInfo(t.sap_doc_start, t.sap_doc_end);
        const sapDurStyle = sapDurInfo.text
            ? `color:${sapDurInfo.color};font-weight:800;${sapDurInfo.bg ? `background:${sapDurInfo.bg};` : ''}`
            : 'color:#94a3b8;font-weight:600;';

        return `
            <tr>
                <td><strong>${escapeHtml(t.queue)}</strong></td>
                <td>${dateBadge}</td>
                <td style="font-weight: 700; color: #0f172a;">${escapeHtml(t.truck_number)}</td>
                <td>${escapeHtml(t.driver_name)}</td>
                <td style="color: #0369a1; font-weight: 700;">${escapeHtml(t.warehouse_recorder || '—')}</td>
                <td style="color: #7c3aed; font-weight: 700;">${escapeHtml(t.sap_manual_dr_recorder || '—')}</td>
                <td>${escapeHtml(t.company || '—')}</td>
                <td>${escapeHtml(t.load_type)}</td>
                <td>${escapeHtml(t.destination)}</td>
                <td><span class="badge badge-waiting">${escapeHtml(t.priority)}</span></td>
                <td>${t.loading_door ? 'Door ' + escapeHtml(t.loading_door) : '—'}</td>
                <td>${escapeHtml(t.arrival_time || '—')}</td>
                <td>${escapeHtml(t.called_time || '—')}</td>
                <td>${escapeHtml(t.loading_time || '—')}</td>
                <td>${escapeHtml(t.completed_time || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.doc_transfer_to_sap || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.doc_received_from_warehouse || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.sap_analyst || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.sap_doc_start || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.sap_doc_end || '—')}</td>
                <td style="${sapDurStyle}">${escapeHtml(sapDurInfo.text || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.remarks || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.doc_transfer_to_warehouse || '—')}</td>
                <td>${escapeHtml(t.departed_time || '—')}</td>
                <td><span class="badge badge-${(t.status || '').toLowerCase()}">${escapeHtml(t.status)}</span>${reasonHtml}</td>
            </tr>
        `;
    }).join('');
}

// Helper: convert already-cached navbar MHC logo to pure base64 PNG (0 extra network requests)
// Draws at exact 1:1 Excel pixel dimensions (74x78px) with the 360:412 logo centered inside A1:A3 (80x84px)
// so the logo placeholder has zero wasted side margin and sits perfectly centered
function getCachedMhcLogoBase64() {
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
        return {
            base64,
            pxW: canvasW,
            pxH: canvasH,
            ptW: (canvasW * 0.75).toFixed(1),
            ptH: (canvasH * 0.75).toFixed(1)
        };
    } catch (e) {
        return null;
    }
}

function wrapBase64Lines(b64, lineLen = 76) {
    const out = [];
    for (let i = 0; i < b64.length; i += lineLen) {
        out.push(b64.slice(i, i + lineLen));
    }
    return out.join('\r\n');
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

// ── Export to Compact Branded Official Report (.xls) with MHC Logo, AutoFilter & Freeze Panes ──
// 100% client-side in browser — 0 extra Render/Supabase bandwidth
function exportExcel() {
    if (reportTrucks.length === 0) {
        alert('No records available to export.');
        return;
    }

    const logoInfo = getCachedMhcLogoBase64();
    const generatedStr = new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const filterLabel = currentFilterDesc.replace(/_/g, ' ');

    // 25 columns: WH Recorder & Recorder (Manual DR) side-by-side + SAP Duration (Hrs/Mins) after SAP Doc End
    const cols = [
        { label: 'Queue Number', w: 80, bg: '#166534' },
        { label: 'Date', w: 82, bg: '#166534' },
        { label: 'Truck / Plate Number', w: 98, bg: '#166534' },
        { label: 'Driver Name', w: 108, bg: '#166534' },
        { label: 'Warehouse Recorder', w: 100, bg: '#15803d' },
        { label: 'Recorder (Manual DR)', w: 104, bg: '#5b21b6' },
        { label: 'Company / Hauler', w: 108, bg: '#166534' },
        { label: 'Contact Number', w: 92, bg: '#166534' },
        { label: 'Product / Load', w: 92, bg: '#166534' },
        { label: 'Destination', w: 96, bg: '#166534' },
        { label: 'Reference / FO / SO', w: 94, bg: '#166534' },
        { label: 'Priority Category', w: 84, bg: '#166534' },
        { label: 'Loading Door', w: 70, bg: '#166534' },
        { label: 'Arrival Time', w: 80, bg: '#14532d' },
        { label: 'Called Time', w: 80, bg: '#14532d' },
        { label: 'Times Called', w: 68, bg: '#14532d' },
        { label: 'Loading Time', w: 80, bg: '#14532d' },
        { label: 'Completed Time', w: 82, bg: '#14532d' },
        { label: 'Doc Transfer to SAP', w: 84, bg: '#15803d' },
        { label: 'Doc Received from Warehouse', w: 92, bg: '#15803d' },
        { label: 'SAP Analyst / OTC', w: 104, bg: '#15803d' },
        { label: 'SAP Doc Start', w: 80, bg: '#15803d' },
        { label: 'SAP Doc End', w: 80, bg: '#15803d' },
        { label: 'SAP Duration (Hrs/Mins)', w: 92, bg: '#047857' },
        { label: 'Remarks', w: 150, bg: '#14532d' }
    ];

    const lastColLetter = colIndexToLetter(cols.length);
    const headerRowNum = 5;
    const lastDataRow = headerRowNum + reportTrucks.length;
    const filterRange = `$A$${headerRowNum}:$${lastColLetter}$${lastDataRow}`;

    const colGroupHtml = cols.map(c => `<col style="width:${c.w}px;">`).join('');
    const thHtml = cols.map((c, idx) => {
        const afAttr = idx === 0
            ? `x:autofilter="all" x:autofilterrange="${filterRange}"`
            : `x:autofilter="all"`;
        return `<td ${afAttr} align="center" valign="middle" style="background:${c.bg};color:#ffffff;font-weight:bold;font-size:8.5pt;padding:6px 5px;border:1px solid #cbd5e1;text-align:center;vertical-align:middle;word-wrap:break-word;white-space:normal;">${c.label}</td>`;
    }).join('');

    const rowsHtml = reportTrucks.map((t, idx) => {
        const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
        const sapDurInfo = calcSapDurationInfo(t.sap_doc_start, t.sap_doc_end);
        const cells = [
            `<b>${escapeHtml(t.queue || '')}</b>`,
            escapeHtml(t.date || ''),
            `<b>${escapeHtml(t.truck_number || '')}</b>`,
            escapeHtml(t.driver_name || ''),
            `<span style="color:#15803d;font-weight:bold;">${escapeHtml(t.warehouse_recorder || '')}</span>`,
            `<span style="color:#5b21b6;font-weight:bold;">${escapeHtml(t.sap_manual_dr_recorder || '')}</span>`,
            escapeHtml(t.company || ''),
            escapeHtml(t.contact || ''),
            escapeHtml(t.load_type || ''),
            escapeHtml(t.destination || ''),
            escapeHtml(t.reference || ''),
            escapeHtml(t.priority || ''),
            t.loading_door ? `Door ${escapeHtml(t.loading_door)}` : '',
            escapeHtml(t.arrival_time || ''),
            escapeHtml(t.called_time || ''),
            t.call_count ? `${t.call_count}x` : '1x',
            escapeHtml(t.loading_time || ''),
            escapeHtml(t.completed_time || ''),
            escapeHtml(t.doc_transfer_to_sap || ''),
            escapeHtml(t.doc_received_from_warehouse || ''),
            escapeHtml(t.sap_analyst || ''),
            escapeHtml(t.sap_doc_start || ''),
            escapeHtml(t.sap_doc_end || ''),
            `<span style="color:${sapDurInfo.color};font-weight:bold;">${escapeHtml(sapDurInfo.text)}</span>`,
            escapeHtml(t.remarks || '')
        ];

        return `<tr>${cells.map((val, cIdx) => {
            const centerCols = [0, 1, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23];
            const align = centerCols.includes(cIdx) ? 'text-align:center;' : 'text-align:left;';
            const cellBg = (cIdx === 23 && sapDurInfo.bg) ? sapDurInfo.bg : bg;
            return `<td style="background:${cellBg};color:#0f172a;font-size:8.5pt;padding:4px 5px;border:1px solid #e2e8f0;vertical-align:middle;word-wrap:break-word;${align}">${val}</td>`;
        }).join('')}</tr>`;
    }).join('');

    const logoLocation = 'file:///C:/mhc-logo.png';
    const logoHtml = logoInfo
        ? `<img src="${logoLocation}" width="${logoInfo.pxW}" height="${logoInfo.pxH}" style="width:${logoInfo.ptW}pt;height:${logoInfo.ptH}pt;vertical-align:middle;" alt="May Harvest Corporation" />`
        : '<b style="color:#166534;font-size:11pt;">MHC</b>';

    const htmlDoc = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
<!--[if gte mso 9]><xml>
<x:ExcelWorkbook>
  <x:ExcelWorksheets>
    <x:ExcelWorksheet>
      <x:Name>MHC Dispatch Report</x:Name>
      <x:WorksheetOptions>
        <x:FitToPage/>
        <x:Print>
          <x:FitWidth>1</x:FitWidth>
          <x:FitHeight>0</x:FitHeight>
        </x:Print>
        <x:Selected/>
        <x:FreezePanes/>
        <x:FrozenNoSplit/>
        <x:SplitHorizontal>${headerRowNum}</x:SplitHorizontal>
        <x:TopRowBottomPane>${headerRowNum}</x:TopRowBottomPane>
        <x:ActivePane>2</x:ActivePane>
        <x:Panes>
          <x:Pane>
            <x:Number>3</x:Number>
          </x:Pane>
          <x:Pane>
            <x:Number>2</x:Number>
            <x:ActiveRow>${headerRowNum}</x:ActiveRow>
            <x:ActiveCol>0</x:ActiveCol>
          </x:Pane>
        </x:Panes>
      </x:WorksheetOptions>
    </x:ExcelWorksheet>
  </x:ExcelWorksheets>
</x:ExcelWorkbook>
</xml><![endif]-->
<style>
  body { font-family: Calibri, Arial, sans-serif; margin: 0; }
  table { border-collapse: collapse; }
  .banner-left { text-align: left !important; }
</style>
</head>
<body>
  <table>
    <colgroup>${colGroupHtml}</colgroup>
    <tr style="height:26pt;">
      <td rowspan="3" align="center" valign="middle" style="background:#ffffff;text-align:center;vertical-align:middle;padding:2px;border:1px solid #14532d;">${logoHtml}</td>
      <td colspan="${cols.length - 1}" align="left" valign="middle" class="banner-left" style="background:#14532d;color:#ffffff;font-size:14pt;font-weight:bold;padding:5px 12px;border:1px solid #14532d;text-align:left;vertical-align:middle;">&nbsp;MAY HARVEST CORPORATION</td>
    </tr>
    <tr style="height:19pt;">
      <td colspan="${cols.length - 1}" align="left" valign="middle" class="banner-left" style="background:#15803d;color:#dcfce7;font-size:10pt;font-weight:bold;padding:3px 12px;border:1px solid #15803d;text-align:left;vertical-align:middle;">&nbsp;Dispatch Queuing System &mdash; Official Logistics &amp; SAP Audit Report</td>
    </tr>
    <tr style="height:18pt;">
      <td colspan="${cols.length - 1}" align="left" valign="middle" class="banner-left" style="background:#f0fdf4;color:#14532d;font-size:9pt;padding:3px 12px;border:1px solid #bbf7d0;text-align:left;vertical-align:middle;">&nbsp;Filter: <b>${escapeHtml(filterLabel)}</b> &nbsp;|&nbsp; Generated: <b>${escapeHtml(generatedStr)} PHT</b> &nbsp;|&nbsp; Total Records: <b>${reportTrucks.length}</b></td>
    </tr>
    <tr style="height:6pt;"><td colspan="${cols.length}" style="height:6pt;background:#ffffff;border:none;"></td></tr>
    <tr style="height:28pt;">${thHtml}</tr>
    ${rowsHtml}
  </table>
</body>
</html>`;

    // Package as native Microsoft Excel MHTML multipart/related so embedded PNG logo renders reliably offline
    let fileContent = '\uFEFF' + htmlDoc;
    if (logoInfo && logoInfo.base64) {
        const boundary = '----=_MHC_OFFICIAL_REPORT_PART';
        fileContent = [
            'MIME-Version: 1.0',
            `Content-Type: multipart/related; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Location: file:///C:/report.htm',
            'Content-Transfer-Encoding: 8bit',
            'Content-Type: text/html; charset="utf-8"',
            '',
            htmlDoc,
            '',
            `--${boundary}`,
            `Content-Location: ${logoLocation}`,
            'Content-Transfer-Encoding: base64',
            'Content-Type: image/png',
            '',
            wrapBase64Lines(logoInfo.base64),
            '',
            `--${boundary}--`,
            ''
        ].join('\r\n');
    }

    const blob = new Blob([fileContent], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `MHC_Official_Dispatch_Report_${currentFilterDesc.replace(/ /g, '_')}.xls`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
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
        "Times Called", "Loading Time", "Completed Time",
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
        t.loading_time || '', t.completed_time || '',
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
