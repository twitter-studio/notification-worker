/// ISO 8601 date-times in milliseconds since 1970. Strict like `z.iso.datetime`: uppercase `T` and `Z`,
/// required seconds, and real calendar dates only.
package enum DateTime {
  package static func parse(_ text: String, allowsOffset: Bool) -> Int64? {
    let bytes = Array(text.utf8)
    func number(_ start: Int, _ count: Int, _ range: ClosedRange<Int>) -> Int? {
      guard start + count <= bytes.count, bytes[start..<start + count].allSatisfy(isDigit) else { return nil }
      let value = bytes[start..<start + count].reduce(0) { $0 * 10 + Int($1 - 0x30) }
      return range.contains(value) ? value : nil
    }
    func byte(_ index: Int) -> UInt8? { index < bytes.count ? bytes[index] : nil }

    guard let year = number(0, 4, 0...9999), byte(4) == UInt8(ascii: "-"), let month = number(5, 2, 1...12),
      byte(7) == UInt8(ascii: "-"), let day = number(8, 2, 1...daysIn(month: month, of: year)),
      byte(10) == UInt8(ascii: "T"), let hour = number(11, 2, 0...23), byte(13) == UInt8(ascii: ":"),
      let minute = number(14, 2, 0...59),
      byte(16) == UInt8(ascii: ":"), let second = number(17, 2, 0...59)
    else { return nil }
    var index = 19
    var milliseconds = second * 1000
    if byte(index) == UInt8(ascii: ".") {
      index += 1
      let start = index
      var unit = 100
      while let digit = byte(index), isDigit(digit) {
        milliseconds += Int(digit - 0x30) * unit
        unit /= 10
        index += 1
      }
      guard index > start else { return nil }
    }
    var offset = 0
    if byte(index) == UInt8(ascii: "Z") {
      index += 1
    } else if allowsOffset, let sign = byte(index), sign == UInt8(ascii: "+") || sign == UInt8(ascii: "-"),
      let hours = number(index + 1, 2, 0...23), byte(index + 3) == UInt8(ascii: ":"),
      let minutes = number(index + 4, 2, 0...59)
    {
      offset = (hours * 60 + minutes) * (sign == UInt8(ascii: "-") ? -1 : 1)
      index += 6
    } else {
      return nil
    }
    guard index == bytes.count else { return nil }
    let minutes = Int64(daysSinceEpoch(year, month, day)) * 1440 + Int64(hour * 60 + minute - offset)
    return minutes * 60_000 + Int64(milliseconds)
  }

  private static func daysIn(month: Int, of year: Int) -> Int {
    switch month {
    case 2: year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28
    case 4, 6, 9, 11: 30
    default: 31
    }
  }

  private static func daysSinceEpoch(_ year: Int, _ month: Int, _ day: Int) -> Int {
    let shifted = month <= 2 ? year - 1 : year
    let era = (shifted >= 0 ? shifted : shifted - 399) / 400
    let yearOfEra = shifted - era * 400
    let dayOfYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
    return era * 146_097 + yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear - 719_468
  }
}
