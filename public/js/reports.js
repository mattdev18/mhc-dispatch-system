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
                <td colspan="15" style="text-align: center; padding: 35px; color: #64748b;">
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

        return `
            <tr>
                <td><strong>${escapeHtml(t.queue)}</strong></td>
                <td>${dateBadge}</td>
                <td style="font-weight: 700; color: #0f172a;">${escapeHtml(t.truck_number)}</td>
                <td>${escapeHtml(t.driver_name)}</td>
                <td style="color: #0369a1; font-weight: 700;">${escapeHtml(t.warehouse_recorder || '—')}</td>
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
                <td style="color:#7c3aed;font-weight:700;">${escapeHtml(t.sap_manual_dr_recorder || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.sap_doc_start || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.sap_doc_end || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.remarks || '—')}</td>
                <td style="color:#60a5fa;font-weight:600;">${escapeHtml(t.doc_transfer_to_warehouse || '—')}</td>
                <td>${escapeHtml(t.departed_time || '—')}</td>
                <td><span class="badge badge-${(t.status || '').toLowerCase()}">${escapeHtml(t.status)}</span>${reasonHtml}</td>
            </tr>
        `;
    }).join('');
}

// Helper: convert already-cached navbar MHC logo to base64 data URL (0 extra network requests)
function getCachedMhcLogoDataUrl() {
    try {
        const img = document.querySelector('img.mhc-logo');
        if (!img || !img.complete || !img.naturalWidth) return '';
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, 64, 64);
        return canvas.toDataURL('image/png');
    } catch (e) {
        return '';
    }
}

// ── Export to Compact Branded Official Report (.xls) with MHC Logo & Zero Horizontal Scroll ──
// 100% client-side in browser — 0 extra Render/Supabase bandwidth
function exportExcel() {
    if (reportTrucks.length === 0) {
        alert('No records available to export.');
        return;
    }

    const logoDataUrl = getCachedMhcLogoDataUrl();
    const generatedStr = new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const filterLabel = currentFilterDesc.replace(/_/g, ' ');

    // 14 compact columns (~1,180px total) — fits cleanly on 1 monitor screen without left/right scrolling
    const cols = [
        { label: 'Queue', w: 52, bg: '#166534' },
        { label: 'Date', w: 72, bg: '#166534' },
        { label: 'Plate #', w: 86, bg: '#166534' },
        { label: 'Driver', w: 98, bg: '#166534' },
        { label: 'WH Recorder', w: 86, bg: '#0369a1' },
        { label: 'Destination', w: 88, bg: '#166534' },
        { label: 'Priority', w: 68, bg: '#166534' },
        { label: 'Arrival', w: 68, bg: '#0f172a' },
        { label: 'SAP Analyst', w: 95, bg: '#1e3a8a' },
        { label: 'Manual DR', w: 86, bg: '#5b21b6' },
        { label: 'D.O./Prod', w: 64, bg: '#0e7490' },
        { label: 'SAP Start – End', w: 118, bg: '#1e3a8a' },
        { label: 'Departed', w: 68, bg: '#0f172a' },
        { label: 'Status / Remarks', w: 135, bg: '#0f172a' }
    ];

    const colGroupHtml = cols.map(c => `<col style="width:${c.w}px;">`).join('');
    const thHtml = cols.map(c =>
        `<th style="background:${c.bg};color:#ffffff;font-weight:bold;font-size:9pt;padding:5px 4px;border:1px solid #cbd5e1;text-align:center;white-space:nowrap;">${c.label}</th>`
    ).join('');

    const shortTime = (s) => String(s || '').replace(/:(\d{2})\s*(AM|PM)/i, ' $2').trim();

    const rowsHtml = reportTrucks.map((t, idx) => {
        const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
        let statusBadgeColor = '#334155';
        if (t.status === 'Departed') statusBadgeColor = '#166534';
        else if (t.status === 'Completed') statusBadgeColor = '#1e40af';
        else if (t.status === 'Cancelled') statusBadgeColor = '#991b1b';

        const doProd = (t.sap_do_count || t.sap_product_count)
            ? `${t.sap_do_count || '-'} / ${t.sap_product_count || '-'}`
            : '';
        const sapWindow = (t.sap_doc_start || t.sap_doc_end)
            ? `${shortTime(t.sap_doc_start) || '—'} – ${shortTime(t.sap_doc_end) || '—'}`
            : '';
        const noteText = t.remarks || (t.cancellation_reason ? `Cancelled: ${t.cancellation_reason}` : '');
        const statusRemarksHtml = `<b style="color:${statusBadgeColor};">${escapeHtml(t.status || '')}</b>${noteText ? `<br/><span style="color:#475569;font-size:8pt;">${escapeHtml(noteText)}</span>` : ''}`;

        const cells = [
            `<b>${escapeHtml(t.queue)}</b>`,
            escapeHtml(t.date || ''),
            `<b>${escapeHtml(t.truck_number || '')}</b>`,
            escapeHtml(t.driver_name || ''),
            `<span style="color:#0369a1;font-weight:bold;">${escapeHtml(t.warehouse_recorder || '')}</span>`,
            escapeHtml(t.destination || ''),
            escapeHtml(t.priority || ''),
            escapeHtml(shortTime(t.arrival_time)),
            escapeHtml(t.sap_analyst || ''),
            `<span style="color:#5b21b6;font-weight:bold;">${escapeHtml(t.sap_manual_dr_recorder || '')}</span>`,
            escapeHtml(doProd),
            escapeHtml(sapWindow),
            escapeHtml(shortTime(t.departed_time)),
            statusRemarksHtml
        ];

        return `<tr>${cells.map((val, cIdx) => {
            const centerCols = [0, 1, 6, 7, 10, 11, 12];
            const align = centerCols.includes(cIdx) ? 'text-align:center;' : '';
            return `<td style="background:${bg};color:#0f172a;font-size:8.5pt;padding:4px 4px;border:1px solid #e2e8f0;vertical-align:middle;word-wrap:break-word;${align}">${val}</td>`;
        }).join('')}</tr>`;
    }).join('');

    const logoHtml = logoDataUrl
        ? `<img src="${logoDataUrl}" width="42" height="42" style="vertical-align:middle;" alt="MHC Logo" />`
        : '';

    const htmlDoc = `
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="UTF-8">
<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>MHC Dispatch Report</x:Name><x:WorksheetOptions><x:FitToPage/><x:Print><x:FitWidth>1</x:FitWidth><x:FitHeight>0</x:FitHeight></x:Print></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->
<style>
  body { font-family: Calibri, Arial, sans-serif; margin: 0; }
  table { border-collapse: collapse; table-layout: fixed; width: 1184px; }
</style>
</head>
<body>
  <table>
    <colgroup>${colGroupHtml}</colgroup>
    <tr>
      <td colspan="2" rowspan="3" style="background:#0f172a;text-align:center;vertical-align:middle;padding:5px;border:1px solid #0f172a;">${logoHtml}</td>
      <td colspan="${cols.length - 2}" style="background:#0f172a;color:#ffffff;font-size:14pt;font-weight:bold;padding:5px 10px;border:1px solid #0f172a;">MAY HARVEST CORPORATION</td>
    </tr>
    <tr>
      <td colspan="${cols.length - 2}" style="background:#1e3a8a;color:#e0f2fe;font-size:10pt;font-weight:bold;padding:3px 10px;border:1px solid #1e3a8a;">Dispatch Queuing System &mdash; Official Logistics &amp; SAP Audit Report</td>
    </tr>
    <tr>
      <td colspan="${cols.length - 2}" style="background:#f1f5f9;color:#334155;font-size:9pt;padding:3px 10px;border:1px solid #cbd5e1;">Filter: <b>${escapeHtml(filterLabel)}</b> &nbsp;|&nbsp; Generated: <b>${escapeHtml(generatedStr)} PHT</b> &nbsp;|&nbsp; Total Records: <b>${reportTrucks.length}</b></td>
    </tr>
    <tr><td colspan="${cols.length}" style="height:5px;"></td></tr>
    <tr>${thHtml}</tr>
    ${rowsHtml}
  </table>
</body>
</html>`;

    const blob = new Blob(['\uFEFF' + htmlDoc], { type: 'application/vnd.ms-excel;charset=utf-8;' });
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
        "Queue", "Date", "Plate #", "Driver",
        "WH Recorder", "Hauler", "Contact",
        "Load", "Destination", "Ref / FO / SO",
        "Priority", "Door", "Arrival", "Called",
        "Calls", "Loading", "Completed",
        "To SAP", "SAP Recv",
        "SAP Analyst", "Recorder (Manual DR)", "D.O.s", "Products",
        "SAP Start", "SAP End", "Remarks",
        "To WH", "Departed", "Status", "Cancel Reason"
    ];

    const rows = reportTrucks.map(t => [
        t.queue, t.date, t.truck_number, t.driver_name,
        t.warehouse_recorder || '', t.company || '', t.contact || '',
        t.load_type, t.destination, t.reference || '',
        t.priority, t.loading_door ? `D${t.loading_door}` : '',
        t.arrival_time || '', t.called_time || '',
        t.call_count ? `${t.call_count}x` : '1x',
        t.loading_time || '', t.completed_time || '',
        t.doc_transfer_to_sap || '', t.doc_received_from_warehouse || '',
        t.sap_analyst || '', t.sap_manual_dr_recorder || '',
        t.sap_do_count || '', t.sap_product_count || '',
        t.sap_doc_start || '', t.sap_doc_end || '',
        t.remarks || '', t.doc_transfer_to_warehouse || '',
        t.departed_time || '', t.status, t.cancellation_reason || ''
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
