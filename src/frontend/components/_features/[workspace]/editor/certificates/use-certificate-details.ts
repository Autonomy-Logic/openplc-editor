import { type CertificateDetails, certificateDetails } from '@root/middleware/shared/utils/certificates'
import { useEffect, useState } from 'react'

/** The details of `pem`, null while they are computed and for a PEM that breaks the PEM rule. */
export function useCertificateDetails(pem: string): CertificateDetails | null {
  const [details, setDetails] = useState<{ pem: string; details: CertificateDetails | null } | null>(null)

  useEffect(() => {
    let current = true
    certificateDetails(pem)
      .then((computed) => {
        if (current) setDetails({ pem, details: computed })
      })
      .catch(() => {
        if (current) setDetails({ pem, details: null })
      })
    return () => {
      current = false
    }
  }, [pem])

  return details !== null && details.pem === pem ? details.details : null
}
