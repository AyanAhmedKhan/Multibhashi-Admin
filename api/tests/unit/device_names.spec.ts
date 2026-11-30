import { test } from '@japa/runner'
import { SUPPORTED_DEVICES_URL, brandOf, deviceLabel, parseSupportedDevicesCsv, type DeviceName } from '#services/device_names'

/** A slice of Google Play's supported_devices.csv, as it is: every field quoted, CRLF lines. */
const CSV = [
  'Retail Branding,Marketing Name,Device,Model',
  '"Samsung","Galaxy A12","a12","SM-A125F"',
  // A quoted name with a comma, and an escaped quote.
  '"Samsung","Galaxy Tab A 8.0, ""Kids""","gta8","SM-T290"',
  // The same model again (another marketing name): the first row wins.
  '"Samsung","Galaxy A12 Nacho","a12s","SM-A125F"',
  // Same model in another case: still a repeat (MySQL compares case-insensitively).
  '"Samsung","Galaxy A12 (copy)","a12","sm-a125f"',
  // No model: skipped. A model the app's sanitiser would never send: skipped.
  '"Vivo","Y21","2140",""',
  '"Alba","Alba 10""","alba10","Alba 10"""',
  // A brand spelled two ways: the spelling with more rows wins.
  '"vivo","Y20","2027","V2027"',
  '"Vivo","Y21","2140","V2111"',
  '"Vivo","Y33s","2109","V2109"',
  '"realme","realme  8","RMX3085L1","RMX3085"',
  // Neither brand nor name: nothing to add, skipped. A name that is just the code.
  '"","","AD681H","AD681H"',
  '"Oppo","CPH2269","OP4F97","CPH2269"',
].join('\r\n')
const BOM = String.fromCharCode(0xfeff)

const names = (rows: DeviceName[]) => new Map(rows.map((r) => [r.model.toLowerCase(), { brand: r.brand, name: r.name }]))

test.group('Phone model names (design/device-insights §7.5)', () => {
  test('parses the UTF-16LE file with its byte-order mark', ({ assert }) => {
    assert.equal(SUPPORTED_DEVICES_URL, 'https://storage.googleapis.com/play_public/supported_devices.csv')
    const rows = parseSupportedDevicesCsv(Buffer.from(BOM + CSV, 'utf16le'))
    assert.deepEqual(rows, [
      { model: 'SM-A125F', brand: 'Samsung', name: 'Galaxy A12' },
      { model: 'SM-T290', brand: 'Samsung', name: 'Galaxy Tab A 8.0, "Kids"' },
      { model: 'V2027', brand: 'Vivo', name: 'Y20' },
      { model: 'V2111', brand: 'Vivo', name: 'Y21' },
      { model: 'V2109', brand: 'Vivo', name: 'Y33s' },
      { model: 'RMX3085', brand: 'realme', name: 'realme 8' },
      { model: 'CPH2269', brand: 'Oppo', name: 'CPH2269' },
    ])
  })

  test('parses the same file as UTF-8, with or without a BOM, and LF lines', ({ assert }) => {
    const expected = parseSupportedDevicesCsv(Buffer.from(BOM + CSV, 'utf16le'))
    assert.deepEqual(parseSupportedDevicesCsv(Buffer.from(CSV, 'utf8')), expected)
    assert.deepEqual(parseSupportedDevicesCsv(Buffer.from(BOM + CSV.replace(/\r\n/g, '\n') + '\n', 'utf8')), expected)
  })

  test('refuses a file that is not the supported devices list', ({ assert }) => {
    assert.throws(() => parseSupportedDevicesCsv(Buffer.from('a,b,c\n1,2,3', 'utf8')), /Retail Branding/)
  })

  test('labels: brand, name and code; the code alone when unknown; "Not reported" without one', ({ assert }) => {
    const map = names(parseSupportedDevicesCsv(Buffer.from(CSV, 'utf8')))
    assert.equal(deviceLabel('SM-A125F', map), 'Samsung Galaxy A12 (SM-A125F)')
    // Case-insensitive.
    assert.equal(deviceLabel('sm-a125f', map), 'Samsung Galaxy A12 (sm-a125f)')
    // A name that already starts with the brand isn't repeated; a name that is just the code isn't either.
    assert.equal(deviceLabel('RMX3085', map), 'realme 8 (RMX3085)')
    assert.equal(deviceLabel('CPH2269', map), 'Oppo CPH2269')
    assert.equal(deviceLabel('AD681H', map), 'AD681H')
    assert.equal(deviceLabel('XYZ-123', map), 'XYZ-123')
    assert.equal(deviceLabel(null, map), 'Not reported')
    assert.equal(deviceLabel('', map), 'Not reported')
    assert.equal(deviceLabel('SM-A125F', new Map()), 'SM-A125F')
  })

  test('brands: the table brand, "Other / unknown" otherwise', ({ assert }) => {
    const map = names(parseSupportedDevicesCsv(Buffer.from(CSV, 'utf8')))
    assert.equal(brandOf('SM-A125F', map), 'Samsung')
    assert.equal(brandOf('AD681H', map), 'Other / unknown')
    assert.equal(brandOf('XYZ-123', map), 'Other / unknown')
    assert.equal(brandOf(null, map), 'Other / unknown')
  })
})
