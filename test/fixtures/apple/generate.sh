#!/bin/sh
# Test-only certificate chains shaped like Apple's StoreKit 2 signing chain, for test/payments-apple.test.ts.
# Nothing here is trusted outside the tests: the provider trusts only the pinned Apple Root CA - G3.
#
#   root.pem         a test root CA (P-384, like Apple Root CA - G3)
#   intermediate.pem signed by root, CA, carries Apple's WWDR marker 1.2.840.113635.100.6.2.1
#   leaf.pem         signed by intermediate, P-256, carries the App Store receipt-signing marker 1.2.840.113635.100.6.11.1
#   leaf-key.pem     the leaf's private key (signs the test JWS)
#   other-*.pem      the same shape under another root (a chain the provider must refuse)
#   plain-leaf.pem   signed by intermediate without the receipt-signing marker (plain-leaf-key.pem)
#   stray-key.pem    a P-256 key in no chain
#
# Run from this folder with OpenSSL 3 (Git for Windows ships one): sh generate.sh
set -e

days=7300

ext() {
  printf '%s\n' "$1" > ext.tmp
}

chain() {
  prefix="$1"
  openssl ecparam -name secp384r1 -genkey -noout -out "${prefix}root-key.pem"
  openssl req -new -x509 -key "${prefix}root-key.pem" -sha384 -days $days \
    -subj "/CN=Test ${prefix}Root CA/O=PurrNet Tests/C=US" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out "${prefix}root.pem"

  openssl ecparam -name secp384r1 -genkey -noout -out "${prefix}intermediate-key.pem"
  openssl req -new -key "${prefix}intermediate-key.pem" -subj "/CN=Test ${prefix}WWDR/O=PurrNet Tests/C=US" \
    -out int.csr
  ext "basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
1.2.840.113635.100.6.2.1=ASN1:NULL"
  openssl x509 -req -in int.csr -CA "${prefix}root.pem" -CAkey "${prefix}root-key.pem" -CAcreateserial \
    -sha384 -days $days -extfile ext.tmp -out "${prefix}intermediate.pem"

  openssl ecparam -name prime256v1 -genkey -noout -out "${prefix}leaf-key.pem"
  openssl req -new -key "${prefix}leaf-key.pem" -subj "/CN=Test ${prefix}StoreKit Signing/O=PurrNet Tests/C=US" \
    -out leaf.csr
  ext "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
1.2.840.113635.100.6.11.1=ASN1:NULL"
  openssl x509 -req -in leaf.csr -CA "${prefix}intermediate.pem" -CAkey "${prefix}intermediate-key.pem" \
    -CAcreateserial -sha256 -days $days -extfile ext.tmp -out "${prefix}leaf.pem"
}

chain ""
chain "other-"

openssl ecparam -name prime256v1 -genkey -noout -out plain-leaf-key.pem
openssl req -new -key plain-leaf-key.pem -subj "/CN=Test Plain Leaf/O=PurrNet Tests/C=US" -out leaf.csr
ext "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature"
openssl x509 -req -in leaf.csr -CA intermediate.pem -CAkey intermediate-key.pem -CAcreateserial -sha256 \
  -days $days -extfile ext.tmp -out plain-leaf.pem

openssl ecparam -name prime256v1 -genkey -noout -out stray-key.pem

rm -f ext.tmp int.csr leaf.csr ./*.srl
