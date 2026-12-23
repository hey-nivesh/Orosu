const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const mdPath = path.join(__dirname, 'OROSU_MINI_PROJECT_REPORT.md');
const htmlPath = path.join(__dirname, 'temp_report.html');
const docxPath = path.join(__dirname, 'Orosu_Project_Report.docx');

const rawMd = fs.readFileSync(mdPath, 'utf8');

// Parse markdown to HTML
function mdToHtml(md) {
  let html = md;

  // Escape special HTML chars (except in existing tags)
  // Page breaks
  html = html.replace(/\\pagebreak/g, '<div style="page-break-before: always; mso-break-type: section-break;"></div>');

  // Mermaid diagrams: wrap in styled pre/code blocks so Word formats them clearly
  html = html.replace(/```mermaid([\s\S]*?)```/g, (match, p1) => {
    return `<div style="border: 1.5pt solid #1e3a8a; background-color: #f8fafc; padding: 12pt; margin: 14pt 0; font-family: 'Consolas', monospace; font-size: 9.5pt; color: #0f172a; white-space: pre-wrap; line-height: 1.3;"><strong>[SYSTEM ARCHITECTURE & FLOW DIAGRAM SPECIFICATION]</strong><br><br>${escapeHtml(p1.trim())}</div>`;
  });

  // Code blocks
  html = html.replace(/```([a-zA-Z0-9_-]*)([\s\S]*?)```/g, (match, lang, code) => {
    return `<pre style="background-color: #f1f5f9; border: 1pt solid #cbd5e1; padding: 10pt; font-family: 'Consolas', monospace; font-size: 9.5pt; color: #1e293b; line-height: 1.3; white-space: pre-wrap;">${escapeHtml(code.trim())}</pre>`;
  });

  // Horizontal rules
  html = html.replace(/^---$/gm, '<hr style="border: 0; border-top: 1.5pt solid #334155; margin: 20pt 0;" />');

  // Headings
  html = html.replace(/^# (.*$)/gm, '<h1 style="font-family: \'Times New Roman\', serif; font-size: 18pt; font-weight: bold; text-align: center; color: #0f172a; margin-top: 18pt; margin-bottom: 12pt; text-transform: uppercase;">$1</h1>');
  html = html.replace(/^## (.*$)/gm, '<h2 style="font-family: \'Times New Roman\', serif; font-size: 15pt; font-weight: bold; color: #1e3a8a; margin-top: 16pt; margin-bottom: 10pt; text-transform: uppercase;">$1</h2>');
  html = html.replace(/^### (.*$)/gm, '<h3 style="font-family: \'Times New Roman\', serif; font-size: 13pt; font-weight: bold; color: #1e293b; margin-top: 12pt; margin-bottom: 6pt;">$1</h3>');
  html = html.replace(/^#### (.*$)/gm, '<h4 style="font-family: \'Times New Roman\', serif; font-size: 12pt; font-weight: bold; color: #334155; margin-top: 10pt; margin-bottom: 4pt;">$1</h4>');

  // Bold & Italic
  html = html.replace(/\*\*\*(.*?)\*\*\*/g, '<strong><em>$1</em></strong>');
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');

  // Tables
  html = html.replace(/((?:\|(?:[^\n\r]*)\|(?:\r?\n))+)/g, (match) => {
    const lines = match.trim().split(/\r?\n/);
    if (lines.length < 2) return match;

    let tableHtml = '<table style="border-collapse: collapse; width: 100%; margin: 14pt 0; font-family: \'Times New Roman\', serif; font-size: 11pt; border: 1pt solid #94a3b8;">\n';
    let isHeader = true;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (/^\|[-:\s|]+\|$/.test(line)) {
        isHeader = false;
        continue;
      }
      const cells = line.split('|').slice(1, -1);
      const tag = isHeader ? 'th' : 'td';
      const cellBg = isHeader ? 'background-color: #e2e8f0; font-weight: bold; color: #0f172a;' : (i % 2 === 0 ? 'background-color: #f8fafc;' : 'background-color: #ffffff;');
      
      tableHtml += '  <tr>\n';
      for (const cell of cells) {
        tableHtml += `    <${tag} style="border: 1pt solid #cbd5e1; padding: 6pt 8pt; text-align: left; vertical-align: top; ${cellBg}">${cell.trim()}</${tag}>\n`;
      }
      tableHtml += '  </tr>\n';
    }
    tableHtml += '</table>\n';
    return tableHtml;
  });

  // Math equations: format nicely
  html = html.replace(/\$\$([\s\S]*?)\$\$/g, (match, p1) => {
    return `<div style="text-align: center; margin: 12pt 0; font-family: 'Cambria Math', 'Times New Roman', serif; font-style: italic; font-size: 12pt; background-color: #f8fafc; padding: 8pt; border: 0.5pt solid #cbd5e1;">${p1.trim()}</div>`;
  });
  html = html.replace(/\$([^\$\n]+)\$/g, '<em style="font-family: \'Cambria Math\', serif;">$1</em>');

  // Bullet items
  html = html.replace(/^[ \t]*[-*][ \t]+(.*)$/gm, '<li style="margin-bottom: 4pt; font-family: \'Times New Roman\', serif; font-size: 12pt; line-height: 1.5;">$1</li>');
  html = html.replace(/((?:<li[\s\S]*?<\/li>\s*)+)/g, '<ul style="margin: 8pt 0 10pt 24pt;">$1</ul>');

  // Ordered list items
  html = html.replace(/^[ \t]*\d+\.[ \t]+(.*)$/gm, '<li class="ol-item" style="margin-bottom: 4pt; font-family: \'Times New Roman\', serif; font-size: 12pt; line-height: 1.5;">$1</li>');

  // Paragraphs
  const paragraphs = html.split(/\n\s*\n/);
  html = paragraphs.map(p => {
    const trimmed = p.trim();
    if (trimmed.startsWith('<h') || trimmed.startsWith('<table') || trimmed.startsWith('<div') || trimmed.startsWith('<ul') || trimmed.startsWith('<pre') || trimmed.startsWith('<hr')) {
      return trimmed;
    }
    return `<p style="font-family: 'Times New Roman', serif; font-size: 12pt; line-height: 1.5; text-align: justify; margin-bottom: 8pt;">${trimmed}</p>`;
  }).join('\n');

  return html;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const styledHtml = `
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>OROSU Project Report</title>
<style>
  @page {
    size: A4;
    margin: 25mm 25mm 25mm 30mm;
  }
  body {
    font-family: 'Times New Roman', Times, serif;
    font-size: 12pt;
    line-height: 1.5;
    color: #111111;
  }
  h1, h2, h3, h4 {
    font-family: 'Times New Roman', Times, serif;
  }
  p {
    margin-bottom: 8pt;
    text-align: justify;
    text-justify: inter-word;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    margin-top: 10pt;
    margin-bottom: 12pt;
  }
  th, td {
    border: 1pt solid #94a3b8;
    padding: 6pt;
    font-size: 11pt;
  }
  th {
    background-color: #f1f5f9;
    font-weight: bold;
  }
</style>
</head>
<body>
${mdToHtml(rawMd)}
</body>
</html>
`;

fs.writeFileSync(htmlPath, styledHtml, 'utf8');
console.log('Styled HTML written to:', htmlPath);

// Execute PowerShell to open temp_report.html in Word and save as docx
const winHtmlPath = htmlPath.replace(/\//g, '\\\\');
const winDocxPath = docxPath.replace(/\//g, '\\\\');

const psScript = `
$ErrorActionPreference = 'Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = $false
try {
    $doc = $word.Documents.Open("${winHtmlPath}")
    $doc.SaveAs2("${winDocxPath}", 16)
    $doc.Close()
    Write-Output 'DOCX_EXPORT_SUCCESS'
} finally {
    $word.Quit()
}
`;

fs.writeFileSync(path.join(__dirname, 'export_docx.ps1'), psScript, 'utf8');
console.log('Running Word automation script...');

try {
  const result = execSync('powershell -NoProfile -ExecutionPolicy Bypass -File export_docx.ps1', { cwd: __dirname });
  console.log('Result:', result.toString());
  if (fs.existsSync(docxPath)) {
    console.log('SUCCESS! Generated:', docxPath, 'Size:', fs.statSync(docxPath).size, 'bytes');
  }
} catch (err) {
  console.error('Word automation failed:', err.message);
}
