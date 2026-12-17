/**
 * L0 does not produce customer artifacts. Keep this beforePack gate until the
 * release signature, package integrity, and independent acceptance gates land.
 */
module.exports = async function blockCommercialOfflinePackaging() {
  throw new Error('COMMERCIAL_PACKAGE_RELEASE_GATE_PENDING')
}
