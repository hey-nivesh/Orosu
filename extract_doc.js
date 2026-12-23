const fs = require('fs');

const buf = fs.readFileSync('e:/Personal Projects/Orosu/Mini Project report format III SEM_1.doc');

// Simple extraction of printable strings (both 1-byte ASCII and 2-byte UTF-16LE)
let asciiStrings = [];
let currentAscii = '';
for (let i = 0; i < buf.length; i++) {
  const b = buf[i];
  if ((b >= 32 && b <= 126) || b === 10 || b === 13 || b === 9) {
    currentAscii += String.fromCharCode(b);
  } else {
    if (currentAscii.trim().length > 3) {
      asciiStrings.push(currentAscii.trim());
    }
    currentAscii = '';
  }
}

// UTF-16LE
let utf16Strings = [];
let currentUtf16 = '';
for (let i = 0; i < buf.length - 1; i += 2) {
  const code = buf.readUInt16LE(i);
  if ((code >= 32 && code <= 126) || code === 10 || code === 13 || code === 9) {
    currentUtf16 += String.fromCharCode(code);
  } else {
    if (currentUtf16.trim().length > 3) {
      utf16Strings.push(currentUtf16.trim());
    }
    currentUtf16 = '';
  }
}

fs.writeFileSync('e:/Personal Projects/Orosu/extracted_ascii.txt', asciiStrings.join('\n'));
fs.writeFileSync('e:/Personal Projects/Orosu/extracted_utf16.txt', utf16Strings.join('\n'));
console.log('Ascii items:', asciiStrings.length, 'Utf16 items:', utf16Strings.length);
