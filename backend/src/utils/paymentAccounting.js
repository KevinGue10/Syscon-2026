const { Op } = require('sequelize');

const isCouponPayment = payment => payment?.provider === 'coupon' || payment?.paymentMethod === 'coupon';

// Preserve legacy cash payments with NULL provider/method; exclude either coupon marker.
const cashPaymentWhere = (where = {}) => ({ ...where, [Op.and]: [
  { [Op.or]: [{ provider: { [Op.ne]: 'coupon' } }, { provider: null }] },
  { [Op.or]: [{ paymentMethod: { [Op.ne]: 'coupon' } }, { paymentMethod: null }] },
] });

const approvedPaymentAccounting = (payments = []) => {
  let cashCents = 0, discountCents = 0;
  for (const payment of payments) {
    if (payment.status !== 'approved') continue;
    if (isCouponPayment(payment)) discountCents += Math.round(Number(payment.amountUsd || 0) * 100);
    else cashCents += Math.round(Number(payment.amountUsd || 0) * 100);
  }
  return { cashPaidUsd: cashCents / 100, discountUsd: discountCents / 100 };
};

const approvedPaymentTotals = (payments = []) => {
  const approved = payments.filter(payment => payment.status === 'approved' && !isCouponPayment(payment));
  const missingCopCount = approved.filter(payment => payment.amountCop == null || payment.amountCop === '' || !Number.isFinite(Number(payment.amountCop))).length;
  return {
    amountUsd: approvedPaymentAccounting(approved).cashPaidUsd,
    amountCop: missingCopCount ? null : approved.reduce((sum, payment) => sum + Math.round(Number(payment.amountCop) * 100), 0) / 100,
    count: approved.length,
    missingCopCount,
  };
};

const participantExportAmount = ({ payments = [], registration, referencePayment, exchangeRate }) => {
  const approved = approvedPaymentTotals(payments);
  if (approved.count) return { amountUsd: approved.amountUsd, amountCop: approved.amountCop,
    basis: 'Approved payments received', copBasis: approved.missingCopCount ? 'Incomplete stored COP amounts' : 'Stored payment amounts' };
  const activeReference = referencePayment && !isCouponPayment(referencePayment) &&
    ['pending', 'pending_link', 'pending_payment', 'pending_validation'].includes(referencePayment.status);
  const outstanding = registration?.pendingAmount ?? (activeReference ? referencePayment.amountUsd : null);
  if (outstanding == null || !Number.isFinite(Number(outstanding))) {
    return { amountUsd: null, amountCop: null, basis: 'No calculated balance available', copBasis: 'Unavailable' };
  }
  const amountUsd = Math.max(0, Math.round(Number(outstanding) * 100) / 100);
  if (activeReference && Math.round(Number(referencePayment.amountUsd) * 100) === Math.round(amountUsd * 100) &&
      referencePayment.amountCop != null && referencePayment.amountCop !== '' && Number.isFinite(Number(referencePayment.amountCop))) {
    return { amountUsd, amountCop: Number(referencePayment.amountCop), basis: 'Outstanding balance (not received)', copBasis: 'Stored pending payment amount' };
  }
  const rate = Number(exchangeRate);
  return { amountUsd, amountCop: amountUsd === 0 ? 0 : Number.isFinite(rate) && rate > 0 ? Math.round(amountUsd * rate * 100) / 100 : null,
    basis: 'Outstanding balance (not received)', copBasis: amountUsd === 0 ? 'Zero balance' : Number.isFinite(rate) && rate > 0 ? 'Estimated using latest stored USD/COP rate' : 'Exchange rate unavailable' };
};

module.exports = { isCouponPayment, cashPaymentWhere, approvedPaymentAccounting, approvedPaymentTotals, participantExportAmount };
