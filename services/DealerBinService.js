const Bin = require('../models/Bin');
function normalizeBin(value) {
  return String(value || '').trim().toUpperCase();
}

async function ensureActiveDealerBin(dealerCode, binLocation, dependencies = {}) {
  const BinModel = dependencies.Bin || Bin;
  const dealer = String(dealerCode || '').trim().toUpperCase();
  const binCode = normalizeBin(binLocation);
  if (!dealer || !binCode) throw new Error('Dealer code and bin location are required.');
  // A bin typed into the explicit INWARD bin field is an intentional request
  // to create a dealer-scoped location. Other callers (notably offline sync)
  // retain the Bin Master-only rule so partial scanner input cannot add bins.
  let bin = await BinModel.findOne({ dealerCode: dealer, binCode }).lean();
  if (!bin) {
    if (dependencies.createForInward === true) {
      try {
        bin = dependencies.Bin
          ? await BinModel.create({ dealerCode: dealer, binCode, binName: binCode, active: true })
          : (await require('./CentralBinService').create(dealer, binCode)).bin;
        return { bin, created: true, reactivated: false };
      } catch (error) {
        // A simultaneous explicit entry may have created the same scoped bin.
        bin = await BinModel.findOne({ dealerCode: dealer, binCode }).lean();
        if (bin) return { bin, created: false, reactivated: false };
        throw error;
      }
    }
    const error = new Error(`Bin ${binCode} does not exist for dealer ${dealer}. Tap Create Bin if permitted, or add it in Bin Master / Sequence Creation.`);
    error.status = 422;
    error.code = 'BIN_NOT_AUTHORIZED';
    throw error;
  }
  if (bin.active === false || bin.isArchived) {
    if (dependencies.reactivateForInward === true) {
      if (dependencies.Bin) {
        bin = await BinModel.findOneAndUpdate({ dealerCode: dealer, binCode }, { $set: {
          active: true,
          isArchived: false,
          archivedAt: null,
          restoredAt: new Date(),
          restoreReason: 'Selected as the source bin for a new inward scan.'
        } }, { new: true }).lean();
      } else {
        const restored = await require('./CentralBinService').restoreForInwardScan(dealer, binCode);
        bin = restored.bin;
      }
      return { bin, created: false, reactivated: true };
    }
    const error = new Error(`Bin ${binCode} is inactive for dealer ${dealer}. Reactivate it in Bin Master before using it.`);
    error.status = 422;
    error.code = 'BIN_INACTIVE';
    throw error;
  }
  return { bin, created: false, reactivated: false };
}

// Stock does not revoke an authorized empty bin. Only recover stocked identities.
async function syncBinsWithCurrentStock(dealerCode, binCodes = [], dependencies = {}) {
  if (dependencies.Bin) {
    const bins = await dependencies.Bin.find({ dealerCode: normalizeBin(dealerCode) }).lean();
    return { activated: [], deactivated: [], unchanged: bins.map(bin => bin.binCode) };
  }
  const result = await require('./CentralBinService').recoverStockBins(dealerCode);
  return { activated: result.restored, deactivated: [], unchanged: [] };
}

module.exports = { ensureActiveDealerBin, normalizeBin, syncBinsWithCurrentStock };
