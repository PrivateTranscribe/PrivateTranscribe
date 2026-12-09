import { describe, expect, it } from "vitest";

const {
  SIGNERS,
  describeCertificate,
  judgeSignature,
  parseDistinguishedName,
  readSignatureLine,
} = require("../../../src/helpers/authenticodeSigner");

// Test certificates made with openssl on 2026-12-07: a CA named like
// Microsoft's Artifact Signing CA ("C=US, O=Microsoft Corporation,
// CN=Microsoft ID Verified CS AOC CA 03") and another CA ("Some Other CA").
// Their bytes are what PowerShell sends as SignerCertificate.RawData; Windows
// decides whether the chain is trusted, so these never need to be.
const CERTS = {
  // CN=Julsgaard Products, O=Julsgaard Products, L=Aalborg, C=DK
  good: "MIIB+DCCAZ2gAwIBAgIUCIRzXOYCp8ir3kEhxEb9XsbuKbQwCgYIKoZIzj0EAwIwWjELMAkGA1UEBhMCVVMxHjAcBgNVBAoMFU1pY3Jvc29mdCBDb3Jwb3JhdGlvbjErMCkGA1UEAwwiTWljcm9zb2Z0IElEIFZlcmlmaWVkIENTIEFPQyBDQSAwMzAeFw0yNjEyMDcyMjI5MzdaFw0zNjEyMDQyMjI5MzdaMFkxCzAJBgNVBAYTAkRLMRAwDgYDVQQHDAdBYWxib3JnMRswGQYDVQQKDBJKdWxzZ2FhcmQgUHJvZHVjdHMxGzAZBgNVBAMMEkp1bHNnYWFyZCBQcm9kdWN0czBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOe1Jj0nHII4A3vwE6D9rE7LjrxVAcSz0nJe85P8a/jJQZgJtVn/EEJk7iGfu4y0miAjEQsWh/HNRycJbY5QzIOjQjBAMB0GA1UdDgQWBBS/kLsau780y51v0DyqSn5pHYQptjAfBgNVHSMEGDAWgBTmRT7qpw/NTw5RYfcpG0A4mEKecDAKBggqhkjOPQQDAgNJADBGAiEA+KHo0CBgyG31wv0BP+11x85FyJw94WMW6h0Aw8bsIwoCIQCE4tbUvlD5qKkwTuMbATJ38qy0upY/pV7qhEWhcudoXQ==",
  // OU="x, CN=Julsgaard Products, O=y", CN=Evil Corp, O=Julsgaard Products, C=DK
  hostile:
    "MIICBDCCAaqgAwIBAgIUCIRzXOYCp8ir3kEhxEb9XsbuKbUwCgYIKoZIzj0EAwIwWjELMAkGA1UEBhMCVVMxHjAcBgNVBAoMFU1pY3Jvc29mdCBDb3Jwb3JhdGlvbjErMCkGA1UEAwwiTWljcm9zb2Z0IElEIFZlcmlmaWVkIENTIEFPQyBDQSAwMzAeFw0yNjEyMDcyMjI5MzdaFw0zNjEyMDQyMjI5MzdaMGYxCzAJBgNVBAYTAkRLMRswGQYDVQQKDBJKdWxzZ2FhcmQgUHJvZHVjdHMxJjAkBgNVBAsMHXgsIENOPUp1bHNnYWFyZCBQcm9kdWN0cywgTz15MRIwEAYDVQQDDAlFdmlsIENvcnAwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATntSY9JxyCOAN78BOg/axOy468VQHEs9JyXvOT/Gv4yUGYCbVZ/xBCZO4hn7uMtJogIxELFofxzUcnCW2OUMyDo0IwQDAdBgNVHQ4EFgQUv5C7Gru/NMudb9A8qkp+aR2EKbYwHwYDVR0jBBgwFoAU5kU+6qcPzU8OUWH3KRtAOJhCnnAwCgYIKoZIzj0EAwIDSAAwRQIgdfYSTdYIUyu9XFpwQ9TfONjCsZW2QlMyBdJb7a1K6OcCIQCXd6DpuJDXLMkkM1CwzSNgQu2llq0U1XsY1eUffLiGXg==",
  // CN=Julsgaard Products and CN=Evil Corp, O=Julsgaard Products, C=DK
  twoCommonNames:
    "MIIB+TCCAZ+gAwIBAgIUCIRzXOYCp8ir3kEhxEb9XsbuKbYwCgYIKoZIzj0EAwIwWjELMAkGA1UEBhMCVVMxHjAcBgNVBAoMFU1pY3Jvc29mdCBDb3Jwb3JhdGlvbjErMCkGA1UEAwwiTWljcm9zb2Z0IElEIFZlcmlmaWVkIENTIEFPQyBDQSAwMzAeFw0yNjEyMDcyMjI5MzdaFw0zNjEyMDQyMjI5MzdaMFsxCzAJBgNVBAYTAkRLMRswGQYDVQQKDBJKdWxzZ2FhcmQgUHJvZHVjdHMxGzAZBgNVBAMMEkp1bHNnYWFyZCBQcm9kdWN0czESMBAGA1UEAwwJRXZpbCBDb3JwMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE57UmPSccgjgDe/AToP2sTsuOvFUBxLPScl7zk/xr+MlBmAm1Wf8QQmTuIZ+7jLSaICMRCxaH8c1HJwltjlDMg6NCMEAwHQYDVR0OBBYEFL+Quxq7vzTLnW/QPKpKfmkdhCm2MB8GA1UdIwQYMBaAFOZFPuqnD81PDlFh9ykbQDiYQp5wMAoGCCqGSM49BAMCA0gAMEUCIGCv/CG4DHx+0MhOBpux8/wEsw5OezKi+k8301x9uSDlAiEAoDvLZ5fblf7IUGJvgCe+aPVtPGvCwtUoezBBwrdcIB4=",
  // C=DK, O=Julsgaard Products, CN=Julsgaard Products, then the multi-valued
  // RDN OU=x+CN=Evil Corp. Node prints that RDN as one line, "OU=x + CN=Evil Corp".
  multiValued:
    "MIICBDCCAamgAwIBAgIUCIRzXOYCp8ir3kEhxEb9XsbuKbgwCgYIKoZIzj0EAwIwWjELMAkGA1UEBhMCVVMxHjAcBgNVBAoMFU1pY3Jvc29mdCBDb3Jwb3JhdGlvbjErMCkGA1UEAwwiTWljcm9zb2Z0IElEIFZlcmlmaWVkIENTIEFPQyBDQSAwMzAeFw0yNjEyMDcyMjQ4MDFaFw0zNjEyMDQyMjQ4MDFaMGUxCzAJBgNVBAYTAkRLMRswGQYDVQQKDBJKdWxzZ2FhcmQgUHJvZHVjdHMxGzAZBgNVBAMMEkp1bHNnYWFyZCBQcm9kdWN0czEcMAgGA1UECwwBeDAQBgNVBAMMCUV2aWwgQ29ycDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOe1Jj0nHII4A3vwE6D9rE7LjrxVAcSz0nJe85P8a/jJQZgJtVn/EEJk7iGfu4y0miAjEQsWh/HNRycJbY5QzIOjQjBAMB0GA1UdDgQWBBS/kLsau780y51v0DyqSn5pHYQptjAfBgNVHSMEGDAWgBTmRT7qpw/NTw5RYfcpG0A4mEKecDAKBggqhkjOPQQDAgNJADBGAiEAwwf7yD4hDAyzdDrkD+ezo8p8xy94y5VMfpQgY7H4O6ACIQDxptQk8BGQDM9yUJuvf8E1YlkMDI6iEXdfhFh37SnDBA==",
  // The good subject, issued by "Some Other CA"
  otherIssuer:
    "MIIB2TCCAYCgAwIBAgIUN3C0yx/y9ZRLWfud5ifOLadM2wEwCgYIKoZIzj0EAwIwPTELMAkGA1UEBhMCVVMxFjAUBgNVBAoMDVNvbWUgT3RoZXIgQ0ExFjAUBgNVBAMMDVNvbWUgT3RoZXIgQ0EwHhcNMjYxMjA3MjIyOTM3WhcNMzYxMjA0MjIyOTM3WjBZMQswCQYDVQQGEwJESzEQMA4GA1UEBwwHQWFsYm9yZzEbMBkGA1UECgwSSnVsc2dhYXJkIFByb2R1Y3RzMRswGQYDVQQDDBJKdWxzZ2FhcmQgUHJvZHVjdHMwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATntSY9JxyCOAN78BOg/axOy468VQHEs9JyXvOT/Gv4yUGYCbVZ/xBCZO4hn7uMtJogIxELFofxzUcnCW2OUMyDo0IwQDAdBgNVHQ4EFgQUv5C7Gru/NMudb9A8qkp+aR2EKbYwHwYDVR0jBBgwFoAUsnbHvWPsiKoFz/wd7fwAViaI/94wCgYIKoZIzj0EAwIDRwAwRAIgM51UEmKIXfd5pqcb2Rix1MmLE5gMl9LPbt5iXGPIMe4CIFGdIbKqi4I8UVuEX774sH0/rV/G4QSe6yvqFxQeg9S2",
  // CN=Microsoft Windows Software Compatibility Publisher, O=Microsoft Corporation, C=US
  microsoft:
    "MIICMDCCAdagAwIBAgIUCIRzXOYCp8ir3kEhxEb9XsbuKbcwCgYIKoZIzj0EAwIwWjELMAkGA1UEBhMCVVMxHjAcBgNVBAoMFU1pY3Jvc29mdCBDb3Jwb3JhdGlvbjErMCkGA1UEAwwiTWljcm9zb2Z0IElEIFZlcmlmaWVkIENTIEFPQyBDQSAwMzAeFw0yNjEyMDcyMjI5MzdaFw0zNjEyMDQyMjI5MzdaMIGRMQswCQYDVQQGEwJVUzETMBEGA1UECAwKV2FzaGluZ3RvbjEQMA4GA1UEBwwHUmVkbW9uZDEeMBwGA1UECgwVTWljcm9zb2Z0IENvcnBvcmF0aW9uMTswOQYDVQQDDDJNaWNyb3NvZnQgV2luZG93cyBTb2Z0d2FyZSBDb21wYXRpYmlsaXR5IFB1Ymxpc2hlcjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOe1Jj0nHII4A3vwE6D9rE7LjrxVAcSz0nJe85P8a/jJQZgJtVn/EEJk7iGfu4y0miAjEQsWh/HNRycJbY5QzIOjQjBAMB0GA1UdDgQWBBS/kLsau780y51v0DyqSn5pHYQptjAfBgNVHSMEGDAWgBTmRT7qpw/NTw5RYfcpG0A4mEKecDAKBggqhkjOPQQDAgNIADBFAiEAoZqrpL8A8ssSXZ+4MyKjODYQiCtequYIbOWh0SOeM5MCIA7FBtdUBVI5u7ljL8xxLNKc9mANejoHvxzNuC8Ocdzs",
};

/** One output line as PowerShell 5.1 writes it: RawData arrives as {value, Count}. */
function line(status: number, cert?: keyof typeof CERTS) {
  const bytes = cert ? [...Buffer.from(CERTS[cert], "base64")] : null;
  return JSON.stringify({
    status,
    certificate: bytes ? { value: bytes, Count: bytes.length } : null,
  });
}

const VALID = 0;

describe("readSignatureLine", () => {
  it("names the status and reads the signer from the certificate", () => {
    expect(readSignatureLine(line(VALID, "good"))).toEqual({
      status: "Valid",
      subject: "C=DK\nL=Aalborg\nO=Julsgaard Products\nCN=Julsgaard Products",
      issuer: "C=US\nO=Microsoft Corporation\nCN=Microsoft ID Verified CS AOC CA 03",
    });
  });

  it("reads a plain byte array and a file with no signer", () => {
    const bytes = [...Buffer.from(CERTS.good, "base64")];
    expect(readSignatureLine(JSON.stringify({ status: 0, certificate: bytes })).subject).toContain(
      "CN=Julsgaard Products"
    );
    expect(readSignatureLine(line(2))).toEqual({
      status: "NotSigned",
      subject: null,
      issuer: null,
    });
  });
});

describe("parseDistinguishedName", () => {
  it("keeps an escaped comma inside its value", () => {
    const names = parseDistinguishedName(readSignatureLine(line(VALID, "hostile")).subject);
    expect(names.get("OU")).toEqual(["x, CN=Julsgaard Products, O=y"]);
    expect(names.get("CN")).toEqual(["Evil Corp"]);
  });

  it("lists each attribute of a multi-valued RDN on its own", () => {
    const names = parseDistinguishedName(readSignatureLine(line(VALID, "multiValued")).subject);
    expect(names.get("CN")).toEqual(["Julsgaard Products", "Evil Corp"]);
    expect(names.get("OU")).toEqual(["x"]);
  });

  it("keeps a line break inside its value, so it cannot add an attribute", () => {
    expect(parseDistinguishedName("CN=a\\0aCN=b\\5c0a").get("CN")).toEqual(["a\nCN=b\\0a"]);

    // The hostile certificate with line breaks in its OU. The reader does not
    // check signatures, so its bytes can be edited in place.
    const der = Buffer.from(CERTS.hostile, "base64");
    const ou = "x, CN=Julsgaard Products, O=y";
    const at = der.indexOf(ou, 0, "latin1");
    der.write(ou.replace(/, /g, "\n "), at, "latin1");
    const names = parseDistinguishedName(describeCertificate(der).subject);
    expect(names.get("OU")).toEqual(["x\n CN=Julsgaard Products\n O=y"]);
    expect(names.get("CN")).toEqual(["Evil Corp"]);
  });
});

describe("judgeSignature", () => {
  const judge = (
    status: number,
    cert: keyof typeof CERTS | undefined,
    signer = SIGNERS.julsgaard
  ) => judgeSignature(readSignatureLine(line(status, cert)), signer);

  it("accepts Julsgaard Products from Microsoft's Artifact Signing CA", () => {
    expect(judge(VALID, "good")).toEqual({ verdict: "ok" });
  });

  it("refuses a subject that hides the publisher's name inside another attribute", () => {
    expect(judge(VALID, "hostile")).toEqual({
      verdict: "not_signed",
      reason: "is signed by Evil Corp, not Julsgaard Products",
    });
  });

  it("refuses a subject with a second common name", () => {
    expect(judge(VALID, "twoCommonNames")).toMatchObject({ verdict: "not_signed" });
  });

  it("refuses a second common name hidden inside a multi-valued RDN", () => {
    expect(judge(VALID, "multiValued")).toEqual({
      verdict: "not_signed",
      reason: "is signed by Julsgaard Products + Evil Corp, not Julsgaard Products",
    });
  });

  it("refuses the publisher's name from another certificate authority", () => {
    expect(judge(VALID, "otherIssuer")).toEqual({
      verdict: "not_signed",
      reason:
        "has a Julsgaard Products certificate issued by Some Other CA, which this app does not accept",
    });
  });

  it("holds the runtime to Microsoft and the engine to Julsgaard Products", () => {
    expect(judge(VALID, "microsoft", SIGNERS.microsoft)).toEqual({ verdict: "ok" });
    expect(judge(VALID, "good", SIGNERS.microsoft)).toMatchObject({ verdict: "not_signed" });
    expect(judge(VALID, "microsoft")).toMatchObject({ verdict: "not_signed" });
  });

  it("calls a file unsigned only when Windows says it is not what was signed", () => {
    // NotSigned, HashMismatch
    expect(judge(2, undefined)).toMatchObject({ verdict: "not_signed" });
    expect(judge(3, "good")).toEqual({
      verdict: "not_signed",
      reason: "has no valid signature (HashMismatch)",
    });
    // UnknownError, NotTrusted, NotSupportedFileFormat, Incompatible: Windows
    // could not finish, which says nothing about the file.
    for (const status of [1, 4, 5, 6]) {
      expect(judge(status, "good")).toMatchObject({ verdict: "unverifiable" });
    }
    expect(judge(4, "good").reason).toBe("could not be checked by Windows (NotTrusted)");
  });
});

describe("scripts/check-signer.js", () => {
  const { checkSigner } = require("../../../scripts/check-signer");

  it("passes the release's own signer and fails the rest", () => {
    expect(checkSigner("julsgaard", CERTS.good)).toEqual({
      code: 0,
      message: "signed by Julsgaard Products",
    });
    expect(checkSigner("julsgaard", CERTS.hostile)).toEqual({
      code: 1,
      message: "The file is signed by Evil Corp, not Julsgaard Products",
    });
    expect(checkSigner("julsgaard", CERTS.otherIssuer).code).toBe(1);
    expect(checkSigner("julsgaard", CERTS.twoCommonNames).code).toBe(1);
    expect(checkSigner("julsgaard", CERTS.multiValued).code).toBe(1);
    expect(checkSigner("microsoft", CERTS.microsoft).code).toBe(0);
  });

  it("refuses bad usage", () => {
    expect(checkSigner("someone", CERTS.good).code).toBe(2);
    expect(checkSigner("julsgaard", "").code).toBe(2);
    expect(checkSigner("julsgaard", "bm90IGEgY2VydA==").code).toBe(2);
  });
});
