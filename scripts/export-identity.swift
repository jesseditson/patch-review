// Writes a certificate and its keychain private key to stdout as a PKCS#12, protected with the
// password in P12_PASSWORD. macOS asks before letting the key out, and only exports a certificate
// that is in the keychain itself, so this adds it.

import Foundation
import Security

func check(_ status: OSStatus) {
    guard status != errSecSuccess else { return }
    let message = SecCopyErrorMessageString(status, nil) as String? ?? "error \(status)"
    FileHandle.standardError.write(Data("Keychain: \(message)\n".utf8))
    exit(1)
}

let der = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
guard let certificate = SecCertificateCreateWithData(nil, der as CFData) else {
    check(errSecUnknownFormat)
    exit(1)
}
let added = SecCertificateAddToKeychain(certificate, nil)
if added != errSecDuplicateItem { check(added) }

var found: CFTypeRef?
check(
    SecItemCopyMatching(
        [kSecClass: kSecClassIdentity, kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitAll] as CFDictionary,
        &found))
let identity = (found as! [SecIdentity]).first {
    var own: SecCertificate?
    SecIdentityCopyCertificate($0, &own)
    return own.map { SecCertificateCopyData($0) as Data } == der
}
if identity == nil { check(errSecItemNotFound) }

let password = ProcessInfo.processInfo.environment["P12_PASSWORD"]! as CFString
var parameters = SecItemImportExportKeyParameters()
parameters.version = UInt32(SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION)
parameters.passphrase = Unmanaged.passUnretained(password)
var p12: CFData?
check(SecItemExport(identity!, .formatPKCS12, [], &parameters, &p12))
FileHandle.standardOutput.write(p12! as Data)
