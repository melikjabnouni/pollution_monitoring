/**
 * SERVICE : PDF GENERATOR
 * Génère des rapports PDF — layout professionnel une page A4
 * Utilise Puppeteer pour convertir HTML en PDF
 */

const puppeteer = require('puppeteer');
const fs = require('fs').promises;
const path = require('path');

class PdfGeneratorService {
  constructor() {
    this.uploadsDir = path.join(__dirname, '../uploads/reports');
  }

  async ensureUploadsDir() {
    try { await fs.access(this.uploadsDir); }
    catch { await fs.mkdir(this.uploadsDir, { recursive: true }); }
  }

  generateHtmlTemplate(reportData) {
    const {
      title, periodStart, periodEnd, overallScore, polluantScores,
      breachCount, complianceData, generatedAt, td, rco2, kpiTargets,
      regulationRef = 'Décret 2018-928',
    } = reportData;

    const ipeTarget  = kpiTargets?.ipe  ?? 95;
    const tdTarget   = kpiTargets?.td   ?? 2;
    const rco2Target = kpiTargets?.rco2 ?? 5;

    const fmtDate = (d) => new Date(d).toLocaleDateString('fr-FR', { day:'2-digit', month:'2-digit', year:'numeric' });
    const fmtLong = (d) => new Date(d).toLocaleDateString('fr-FR', { day:'numeric', month:'long', year:'numeric' });

    const ipeOk  = overallScore >= ipeTarget;
    const ipeCol = ipeOk ? '#16a34a' : '#dc2626';
    const ipeBg  = ipeOk ? '#dcfce7' : '#fee2e2';

    /* Pills */
    const pills = Object.entries(polluantScores || {}).map(([name, score]) => {
      const ok  = score >= ipeTarget;
      const bg  = ok ? '#dcfce7' : score >= ipeTarget * 0.85 ? '#fef9c3' : '#fee2e2';
      const col = ok ? '#15803d' : score >= ipeTarget * 0.85 ? '#a16207' : '#b91c1c';
      return `<span style="display:inline-flex;align-items:center;gap:4px;background:${bg};color:${col};border-radius:20px;padding:2px 9px;font-size:10px;font-weight:700;white-space:nowrap;">${ok?'✓':'✗'} ${name} ${score}%</span>`;
    }).join('');

    /* Compliance rows */
    const grouped = {};
    (complianceData || []).forEach(item => {
      const base = item.parameter.replace(/ \(.*\)/, '').trim();
      if (!grouped[base]) grouped[base] = { limit: item.limit };
      if (item.parameter.includes('moyenne')) grouped[base].avg = item;
      else if (item.parameter.includes('max')) grouped[base].max = item;
      else grouped[base].avg = item;
    });
    const cRows = Object.entries(grouped).map(([pol, g], i) => {
      const avg = g.avg?.value ?? '—';
      const max = g.max?.value ?? '—';
      const lim = g.limit ?? '—';
      const ok  = (g.avg?.status === 'Conforme' || !g.avg) && (g.max?.status === 'Conforme' || !g.max);
      const sc  = ok ? '#15803d' : '#b91c1c';
      const sb  = ok ? '#dcfce7' : '#fee2e2';
      const bg  = i % 2 === 0 ? '#fff' : '#f8fafc';
      return `<tr style="background:${bg}"><td style="padding:3.5px 7px;font-weight:600;border-bottom:1px solid #e2e8f0">${pol}</td><td style="padding:3.5px 7px;text-align:center;border-bottom:1px solid #e2e8f0">${avg}</td><td style="padding:3.5px 7px;text-align:center;border-bottom:1px solid #e2e8f0">${max}</td><td style="padding:3.5px 7px;text-align:center;border-bottom:1px solid #e2e8f0">${lim}</td><td style="padding:3.5px 7px;text-align:center;border-bottom:1px solid #e2e8f0"><span style="background:${sb};color:${sc};padding:1px 7px;border-radius:10px;font-size:9px;font-weight:700">${ok?'✓ Conforme':'✗ Dépasse'}</span></td></tr>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><title>${title||'Rapport'}</title>
<style>
@page{size:A4 portrait;margin:0}
*{margin:0;padding:0;box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:'Segoe UI',Arial,sans-serif;font-size:10px;line-height:1.3;color:#111827;background:#fff;width:210mm;height:297mm;overflow:hidden;padding:8mm 10mm 6mm;display:flex;flex-direction:column;gap:6px}
.hdr{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2.5px solid #1e3a8a;padding-bottom:5px}
.hdr .brand{font-size:8px;font-weight:700;color:#6b7280;letter-spacing:1.2px;text-transform:uppercase}
.hdr h1{font-size:14px;font-weight:800;color:#1e3a8a;margin-top:1px;line-height:1.15}
.hdr-r{text-align:right;font-size:8.5px;color:#6b7280;line-height:1.55}
.bdg{display:inline-block;background:#eff6ff;color:#1d4ed8;border-radius:3px;padding:1px 6px;font-weight:700;font-size:8.5px}
.top{display:flex;gap:7px;align-items:stretch}
.ipe{background:linear-gradient(135deg,#1e3a8a 0%,#4f46e5 55%,#7c3aed 100%);color:#fff;border-radius:8px;padding:9px 14px;text-align:center;display:flex;flex-direction:column;justify-content:center;min-width:110px}
.ipe .num{font-size:38px;font-weight:900;line-height:1;letter-spacing:-2px}
.ipe .sub{font-size:7.5px;opacity:.8;text-transform:uppercase;letter-spacing:.5px;margin-top:3px}
.ipe .sp{margin-top:5px;display:inline-block;border-radius:20px;padding:2px 8px;font-size:9px;font-weight:700}
.kg{flex:1;display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(2,1fr);gap:5px}
.kc{background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:5px 8px}
.kc .v{font-size:17px;font-weight:800;color:#1e40af;line-height:1}
.kc .v.g{color:#16a34a}.kc .v.r{color:#dc2626}.kc .v.o{color:#d97706}
.kc .n{font-size:8px;color:#64748b;margin-top:2px;line-height:1.2}
.kc .t{font-size:7px;color:#94a3b8;margin-top:1px}
.pl-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:4px 8px}
.pl-lbl{font-size:8px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.5px;margin-right:3px;white-space:nowrap}
.stitle{font-size:9.5px;font-weight:700;color:#1e40af;border-left:3px solid #3b82f6;padding-left:5px;text-transform:uppercase;letter-spacing:.3px;margin-bottom:4px}
table.ct{width:100%;border-collapse:collapse;font-size:9px}
table.ct thead tr{background:#1e3a8a}
table.ct thead th{padding:4px 7px;color:#fff;font-weight:600;font-size:8.5px;text-align:left}
table.ct thead th:not(:first-child){text-align:center}
.ftr{display:flex;justify-content:space-between;align-items:center;border-top:1px solid #e5e7eb;padding-top:4px;font-size:7.5px;color:#9ca3af;margin-top:auto}
</style></head>
<body>
<div class="hdr">
  <div><div class="brand">EmissionsIQ &mdash; Surveillance Environnementale</div><h1>${title||'Rapport Environnemental'}</h1></div>
  <div class="hdr-r"><span class="bdg">${fmtDate(periodStart)} &rarr; ${fmtDate(periodEnd)}</span><br>Généré le ${fmtLong(generatedAt)}<br>Réf. ${regulationRef}</div>
</div>
<div class="top">
  <div class="ipe">
    <div class="num">${overallScore}<span style="font-size:15px;opacity:.6">/100</span></div>
    <div class="sub">Indice de Performance<br>Environnementale (IPE)</div>
    <div class="sp" style="background:${ipeBg};color:${ipeCol}">${ipeOk?'✓ Conforme':'✗ Non conforme'}</div>
  </div>
  <div class="kg">
    <div class="kc"><div class="v ${typeof td==='number'&&td<=tdTarget?'g':'r'}">${typeof td==='number'?td.toFixed(1)+'%':'—'}</div><div class="n">Taux de dépassement</div><div class="t">cible ≤ ${tdTarget}%</div></div>
    <div class="kc"><div class="v ${breachCount===0?'g':'r'}">${breachCount}</div><div class="n">Lectures en dépassement</div><div class="t">cible = 0</div></div>
    <div class="kc"><div class="v ${rco2?.reductionPct!=null&&rco2.reductionPct>=rco2Target?'g':'o'}">${rco2?.reductionPct!=null?rco2.reductionPct+'%':'—'}</div><div class="n">RCO₂ vs mois préc.</div><div class="t">cible ≥ ${rco2Target}%</div></div>
    <div class="kc"><div class="v">${rco2?.goalAttainmentPct!=null?rco2.goalAttainmentPct+'%':'—'}</div><div class="n">Atteinte objectif CO₂</div></div>
    <div class="kc"><div class="v ${ipeOk?'g':'r'}" style="font-size:11px">${ipeOk?'Conforme':'Non conforme'}</div><div class="n">Statut IPE</div><div class="t">cible ≥ ${ipeTarget}</div></div>
    <div class="kc"><div class="v">${Object.keys(polluantScores||{}).length}</div><div class="n">Polluants surveillés</div></div>
  </div>
</div>
<div class="pl-row"><span class="pl-lbl">Scores par polluant :</span>${pills}</div>
${complianceData&&complianceData.length>0?`<div class="stitle">Données de compliance réglementaire</div><table class="ct"><thead><tr><th>Polluant</th><th>Moy. mesurée</th><th>Max mesuré</th><th>Limite régl.</th><th>Statut</th></tr></thead><tbody>${cRows}</tbody></table>`:''}
<div class="ftr"><span>Rapport généré automatiquement par <strong>EmissionsIQ</strong> — Système de surveillance environnementale industrielle</span><em>Conforme au ${regulationRef} (Tunisie) &amp; directives ANPE</em></div>
</body></html>`;
  }

  async generatePdf(reportData) {
    await this.ensureUploadsDir();
    const reportId = reportData.id || reportData._id;
    const filename = `report_${reportId}_${Date.now()}.pdf`;
    const filepath = path.join(this.uploadsDir, filename);

    const html = this.generateHtmlTemplate({ ...reportData });

    const browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      await page.pdf({
        path: filepath,
        format: 'A4',
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
        printBackground: true,
      });
      return { filename, filepath, url: `/uploads/reports/${filename}` };
    } finally {
      await browser.close();
    }
  }
}

module.exports = new PdfGeneratorService();
