import Foundation
import SystemConfiguration

// Match only these DNS suffixes. Don't append regional names to short hostnames.
let domains = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    .split(separator: "\n").map(String.init)
let resolver: [String: Any] = [
    "ServerAddresses": ["127.0.0.1"],
    "SupplementalMatchDomains": domains,
    "SupplementalMatchDomainsNoSearch": 1,
]
guard CommandLine.arguments.count == 2, !domains.isEmpty,
      SCDynamicStoreSetValue(nil, CommandLine.arguments[1] as CFString, resolver as CFDictionary) else {
    fputs("vpn: could not register split DNS\n", stderr)
    exit(1)
}
