import { csvCell } from '../../client/src/utils/csvCell';

describe('Activity CSV formula-injection guard', () => {
  it('prefixes cells that start with =, +, -, @, tab, or CR before quoting', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('\tplain')).toBe("'\tplain");
    const cr = String.fromCharCode(13);
    expect(csvCell(cr + '=1+1')).toBe('"' + "'" + cr + '=1+1' + '"');
  });

  it('quotes formula payloads that also contain commas or quotes', () => {
    expect(csvCell('=1,2')).toBe('"\'=1,2"');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
  });

  it('leaves ordinary cells unchanged and still quotes commas', () => {
    expect(csvCell('Coffee')).toBe('Coffee');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(null)).toBe('');
    expect(csvCell('Pi payment')).toBe('Pi payment');
  });
});
