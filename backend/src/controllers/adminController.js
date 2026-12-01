const { fn, col, Op } = require('sequelize');
const {
  User,
  Registration,
  Payment,
  Paper,
  PricingRule,
  EventEdition,
  Country,
  DollarRate,
  CustomField,
} = require('../models');
const { PAPER_STATUSES, PARTICIPANT_TYPES, MEMBER_TYPES, PAYMENT_STATUSES, USER_ROLES } = require('../constants/enums');
const asyncHandler = require('../utils/asyncHandler');
const { buildWorkbook } = require('../services/exportService');
const { selectExportPayment } = require('../utils/paymentExport');
const { cashPaymentWhere, approvedPaymentAccounting, approvedPaymentTotals, participantExportAmount } = require('../utils/paymentAccounting');
const { calculateRegistrationTotals } = require('../services/pricingService');
const { createAuditLog } = require('../services/auditService');
const { setUserActiveStatus } = require('../services/userService');
const { sendSuccess, sendError } = require('../utils/responseContract');

const normalizeCustomFieldValues = (values = []) =>
  values.map((item) => ({
    id: item.id,
    customFieldId: item.customFieldId,
    value: item.value,
    customField: item.customField
      ? {
          id: item.customField.id,
          fieldKey: item.customField.fieldKey,
          label: item.customField.label,
          fieldType: item.customField.fieldType,
          appliesTo: item.customField.appliesTo,
        }
      : null,
  }));

const buildPersonalInformation = (user) => ({
  id: user.id,
  firstName: user.firstName,
  lastName: user.lastName,
  email: user.email,
  countryId: user.countryId,
  country: user.country || null,
  city: user.city,
  address: user.address,
  birthDate: user.birthDate,
  gender: user.gender,
  docType: user.docType,
  docNumber: user.docNumber,
  affiliation: user.affiliation,
  phoneNumber: user.phoneNumber,
  occupation: user.occupation,
  active: user.active,
});

const formatRecentRegistrationType = (registration) => {
  if (registration.participationType === PARTICIPANT_TYPES.AUTHOR) {
    return "Author";
  }

  if (registration.isIeeeMember) {
    return "IEEE member";
  }

  if (registration.memberType === MEMBER_TYPES.STUDENT) {
    return "Student";
  }

  return "Attendee";
};

const getDashboardSummaryData = async () => {
  const [registrationsCount, papersCount, acceptedPapersCount, approvedPaymentsTotal, pendingBalancesTotal] = await Promise.all([
    Registration.count(),
    Paper.count(),
    Paper.count({ where: { status: PAPER_STATUSES.ACCEPTED } }),
    Payment.sum('amountUsd', { where: cashPaymentWhere({ status: PAYMENT_STATUSES.APPROVED }) }),
    Registration.sum('pendingAmount', {
      include: [{ association: 'user', attributes: [], required: true, where: { active: true } }],
    }),
  ]);

  return {
    totalRegistrations: Number(registrationsCount || 0),
    papersCount: Number(papersCount || 0),
    acceptedPapers: Number(acceptedPapersCount || 0),
    revenueCollected: Number(approvedPaymentsTotal || 0),
    pendingBalances: Number(pendingBalancesTotal || 0),
  };
};

const getRecentActivityData = async (limit = 10) => {
  const registrations = await Registration.findAll({
    include: [
      { association: 'user', required: true, where: { role: USER_ROLES.USER } },
      { association: 'papers', required: false },
    ],
    order: [['createdAt', 'DESC']],
    limit,
  });

  return registrations.map((registration) => ({
    id: `REG-${registration.id}`,
    participant: registration.user
      ? `${registration.user.firstName} ${registration.user.lastName}`
      : "Unnamed participant",
    type: formatRecentRegistrationType(registration),
    papers: registration.papers?.length || 0,
    paymentStatus: registration.paymentStatus,
    createdAt: registration.createdAt,
  }));
};

const listUsers = asyncHandler(async (req, res) => {
  const where = {};
  if (req.query.active !== undefined) {
    where.active = ['1', 'true'].includes(String(req.query.active).toLowerCase());
  }

  const users = await User.findAll({
    where,
    attributes: { exclude: ['passwordHash'] },
    include: [
      { association: 'country', required: false },
      {
        association: 'registrations',
        required: false,
        separate: true,
        order: [['createdAt', 'DESC'], ['id', 'DESC']],
      },
    ],
    order: [['createdAt', 'DESC']],
  });

  const userIds = users.map((user) => user.id);
  const latestPaymentStatusByUserId = new Map();
  const paymentsByUserId = new Map();

  if (userIds.length) {
    const payments = await Payment.findAll({
      attributes: ['id', 'status', 'createdAt', 'amountUsd', 'amountCop', 'includesTax', 'provider', 'paymentMethod'],
      include: [
        {
          association: 'registration',
          attributes: ['id', 'userId'],
          required: true,
          where: { userId: userIds },
        },
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });

    for (const payment of payments) {
      const paymentUserId = payment.registration?.userId;
      if (paymentUserId) {
        if (!paymentsByUserId.has(paymentUserId)) paymentsByUserId.set(paymentUserId, []);
        paymentsByUserId.get(paymentUserId).push(payment);
      }
    }

    // Use the same priority as the CSV: a successful payment must not be
    // hidden by a later, unused checkout. Keep the API field for compatibility.
    for (const [userId, payments] of paymentsByUserId) {
      latestPaymentStatusByUserId.set(userId, selectExportPayment(payments)?.status || null);
    }
  }

  const latestRate = users.length ? await DollarRate.findOne({
    where: { effectiveDate: { [Op.lte]: new Date() } }, order: [['effectiveDate', 'DESC'], ['id', 'DESC']],
  }) : null;

  return sendSuccess(res, {
    message: "Users retrieved successfully.",
    data: {
      users: users.map((user) => ({
        ...user.toJSON(),
        latestPaymentStatus: latestPaymentStatusByUserId.get(user.id) || null,
        couponDiscountUsd: approvedPaymentAccounting(paymentsByUserId.get(user.id)).discountUsd,
        approvedPaymentTotals: approvedPaymentTotals(paymentsByUserId.get(user.id)),
        exportAmount: participantExportAmount({ payments: paymentsByUserId.get(user.id),
          registration: user.registrations?.[0] || user.toJSON().registrations?.[0],
          referencePayment: selectExportPayment(paymentsByUserId.get(user.id) || []), exchangeRate: latestRate?.rate }),
        exportPayment: (() => {
          const payment = selectExportPayment(paymentsByUserId.get(user.id) || []);
          return payment ? {
            id: payment.id, status: payment.status, amountUsd: payment.amountUsd,
            amountCop: payment.amountCop, createdAt: payment.createdAt,
            includesTax: payment.includesTax,
          } : null;
        })(),
      })),
    },
  });
});

const getUserRegistrationDetails = asyncHandler(async (req, res) => {
  const user = await User.findByPk(req.params.userId, {
    attributes: { exclude: ['passwordHash'] },
    include: [
      { association: 'country', required: false },
      {
        association: 'customFieldValues',
        required: false,
        separate: true,
        order: [['id', 'ASC']],
        include: [{ association: 'customField', required: false }],
      },
    ],
  });

  if (!user) {
    return sendError(res, {
      statusCode: 404,
      message: "User not found.",
    });
  }

  const registrations = await Registration.findAll({
    where: { userId: user.id },
    include: [
      { association: 'eventEdition', required: false },
      {
        association: 'payments',
        required: false,
        separate: true,
        order: [['createdAt', 'DESC']],
      },
      {
        association: 'customFieldValues',
        required: false,
        separate: true,
        order: [['id', 'ASC']],
        include: [{ association: 'customField', required: false }],
      },
      {
        association: 'papers',
        required: false,
        separate: true,
        order: [['createdAt', 'DESC']],
        include: [
          {
            association: 'customFieldValues',
            required: false,
            separate: true,
            order: [['id', 'ASC']],
            include: [{ association: 'customField', required: false }],
          },
        ],
      },
    ],
    order: [['createdAt', 'DESC']],
  });

  const data = {
    personalInformation: buildPersonalInformation(user),
    user: {
      ...user.toJSON(),
      customFieldValues: normalizeCustomFieldValues(user.customFieldValues),
    },
    registrations: registrations.map((registration) => ({
      ...registration.toJSON(),
      paymentSummary: {
        totalAmount: registration.totalAmount,
        paidAmount: registration.paidAmount,
        pendingAmount: registration.pendingAmount,
        paymentStatus: registration.paymentStatus,
        includesTour: registration.includesTour,
        requiresInvoice: registration.requiresInvoice,
        includesTaxes: registration.requiresInvoice,
      },
      payments: (registration.payments || []).map((payment) => ({
        ...payment.toJSON(),
        includesTax:
          payment.includesTax !== undefined
            ? Boolean(payment.includesTax)
            : Boolean(payment.requiresInvoice),
        taxAmount: Number(payment.taxAmount || 0),
      })),
      customFieldValues: normalizeCustomFieldValues(registration.customFieldValues),
      papers: (registration.papers || []).map((paper) => ({
        ...paper.toJSON(),
        customFieldValues: normalizeCustomFieldValues(paper.customFieldValues),
      })),
    })),
  };

  return sendSuccess(res, {
    message: "User details retrieved successfully.",
    data,
  });
});

const listRegistrations = asyncHandler(async (req, res) => {
  const registrations = await Registration.findAll({
    include: ['user', 'eventEdition', 'papers', 'payments'],
    order: [['createdAt', 'DESC']],
  });
  return sendSuccess(res, {
    message: "Registrations retrieved successfully.",
    data: { registrations },
  });
});

const listPayments = asyncHandler(async (req, res) => {
  const payments = await Payment.findAll({
    include: [{ association: 'registration', include: ['user', 'eventEdition'] }],
    order: [['createdAt', 'DESC']],
  });
  return sendSuccess(res, {
    message: "Payments retrieved successfully.",
    data: { payments },
  });
});

const listPapers = asyncHandler(async (req, res) => {
  const papers = await Paper.findAll({
    include: [{ association: 'registration', include: ['user', 'eventEdition'] }],
    order: [['createdAt', 'DESC']],
  });
  return sendSuccess(res, {
    message: "Papers retrieved successfully.",
    data: { papers },
  });
});

const getDashboard = asyncHandler(async (req, res) => {
  const [usersCount, registrationsCount, papersCount, approvedPaymentsTotal, paymentStatusGroups, summary, recentActivity] = await Promise.all([
    User.count(),
    Registration.count(),
    Paper.count(),
    Payment.sum('amountUsd', { where: cashPaymentWhere({ status: PAYMENT_STATUSES.APPROVED }) }),
    Registration.findAll({
      attributes: ['paymentStatus', [fn('COUNT', col('id')), 'count']],
      group: ['paymentStatus'],
      raw: true,
    }),
    getDashboardSummaryData(),
    getRecentActivityData(10),
  ]);

  return sendSuccess(res, {
    message: "Metrics retrieved successfully.",
    data: {
      metrics: {
      usersCount,
      registrationsCount,
      papersCount,
      approvedPaymentsTotal: Number(approvedPaymentsTotal || 0),
      paymentStatusGroups,
      },
      summary,
      recentActivity,
    },
  });
});

const updateUserActiveStatus = asyncHandler(async (req, res) => {
  const user = await setUserActiveStatus(req.params.userId, req.body.active, req.user);

  await createAuditLog({
    userId: req.user.id,
    action: req.body.active ? 'enable-user' : 'disable-user',
    entity: 'user',
    entityId: user.id,
    newValue: { active: user.active },
  });

  return sendSuccess(res, {
    message: user.active ? "Account enabled successfully." : "Account disabled successfully.",
    data: { user },
  });
});

const getDashboardSummary = asyncHandler(async (req, res) => {
  const summary = await getDashboardSummaryData();

  return sendSuccess(res, {
    message: "Dashboard summary retrieved successfully.",
    data: { summary },
  });
});

const getDashboardRecentActivity = asyncHandler(async (req, res) => {
  const parsedLimit = Number(req.query.limit || 10);
  const limit = Number.isNaN(parsedLimit) ? 10 : Math.max(1, Math.min(parsedLimit, 50));
  const recentActivity = await getRecentActivityData(limit);

  return sendSuccess(res, {
    message: "Recent activity retrieved successfully.",
    data: { recentActivity },
  });
});

const createPricingRule = asyncHandler(async (req, res) => {
  const pricingRule = await PricingRule.create(req.body);
  await createAuditLog({
    userId: req.user.id,
    action: 'create',
    entity: 'pricingRule',
    entityId: pricingRule.id,
    newValue: pricingRule.toJSON(),
  });
  return sendSuccess(res, {
    statusCode: 201,
    message: "Pricing rule created successfully.",
    data: { pricingRule },
  });
});

const updatePricingRule = asyncHandler(async (req, res) => {
  const pricingRule = await PricingRule.findByPk(req.params.id);
  if (!pricingRule) {
    return sendError(res, {
      statusCode: 404,
      message: "Pricing rule not found.",
    });
  }

  const oldValue = pricingRule.toJSON();
  await pricingRule.update(req.body);

  const registrations = await Registration.findAll({
    where: {
      eventEditionId: pricingRule.eventEditionId,
      participationType: pricingRule.participationType,
      ...(pricingRule.name === 'Additional Paper' || pricingRule.name === 'Additional Page'
        ? {}
        : { isIeeeMember: pricingRule.isIeeeMember }),
    },
  });

  await Promise.all(registrations.map((registration) => calculateRegistrationTotals(registration.id)));
  await createAuditLog({
    userId: req.user.id,
    action: 'update',
    entity: 'pricingRule',
    entityId: pricingRule.id,
    oldValue,
    newValue: pricingRule.toJSON(),
  });

  return sendSuccess(res, {
    message: "Pricing rule updated successfully.",
    data: { pricingRule },
  });
});

const listPricingRules = asyncHandler(async (req, res) => {
  const pricingRules = await PricingRule.findAll({
    include: ['eventEdition'],
    order: [['createdAt', 'DESC']],
  });
  return sendSuccess(res, {
    message: "Pricing rules retrieved successfully.",
    data: { pricingRules },
  });
});

const exportData = async ({ res, fileName, sheetName, columns, rows }) => {
  const buffer = await buildWorkbook({ sheetName, columns, rows });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename=\"${fileName}\"`);
  res.send(Buffer.from(buffer));
};

const exportUsers = asyncHandler(async (req, res) => {
  const users = await User.findAll({ attributes: { exclude: ['passwordHash'] }, raw: true });
  await exportData({
    res,
    fileName: 'users.xlsx',
    sheetName: 'Users',
    columns: [
      { header: 'ID', key: 'id' },
      { header: 'First Name', key: 'firstName' },
      { header: 'Last Name', key: 'lastName' },
      { header: 'Email', key: 'email' },
      { header: 'Country ID', key: 'countryId' },
      { header: 'City', key: 'city' },
      { header: 'Address', key: 'address' },
      { header: 'Birth Date', key: 'birthDate' },
      { header: 'Gender', key: 'gender' },
      { header: 'Document Type', key: 'docType' },
      { header: 'Document Number', key: 'docNumber' },
      { header: 'Affiliation', key: 'affiliation' },
      { header: 'Phone', key: 'phoneNumber' },
      { header: 'Occupation', key: 'occupation' },
      { header: 'Role', key: 'role' },
      { header: 'Active', key: 'active' },
      { header: 'Created At', key: 'createdAt' },
    ],
    rows: users,
  });
});

const exportRegistrations = asyncHandler(async (req, res) => {
  const registrations = await Registration.findAll({
    include: ['user', 'eventEdition', { association: 'payments', separate: true }],
  });

  await exportData({
    res,
    fileName: 'registrations.xlsx',
    sheetName: 'Registrations',
    columns: [
      { header: 'ID', key: 'id' },
      { header: 'User', key: 'user' },
      { header: 'Event', key: 'event' },
      { header: 'Participation Type', key: 'participationType' },
      { header: 'Attendance Type', key: 'attendanceType' },
      { header: 'Member Type', key: 'memberType' },
      { header: 'Total Amount', key: 'totalAmount' },
      { header: 'Money received (USD)', key: 'paidAmount' },
      { header: 'Coupon discounts (USD) - not revenue', key: 'couponDiscountUsd' },
      { header: 'Pending Amount', key: 'pendingAmount' },
      { header: 'Payment Status', key: 'paymentStatus' },
      { header: 'Status', key: 'status' },
      { header: 'Created At', key: 'createdAt' },
    ],
    rows: registrations.map((registration) => ({
      id: registration.id,
      user: `${registration.user.firstName} ${registration.user.lastName}`,
      event: registration.eventEdition.name,
      participationType: registration.participationType,
      attendanceType: registration.attendanceType,
      memberType: registration.memberType,
      totalAmount: registration.totalAmount,
      paidAmount: approvedPaymentAccounting(registration.payments).cashPaidUsd,
      couponDiscountUsd: approvedPaymentAccounting(registration.payments).discountUsd,
      pendingAmount: registration.pendingAmount,
      paymentStatus: registration.paymentStatus,
      status: registration.status,
      createdAt: registration.createdAt,
    })),
  });
});

const exportPayments = asyncHandler(async (req, res) => {
  const payments = await Payment.findAll({
    where: cashPaymentWhere(),
    include: [{ association: 'registration', include: ['user'] }],
  });

  await exportData({
    res,
    fileName: 'payments.xlsx',
    sheetName: 'Payments',
    columns: [
      { header: 'ID', key: 'id' },
      { header: 'Registration ID', key: 'registrationId' },
      { header: 'User', key: 'user' },
      { header: 'Amount USD', key: 'amountUsd' },
      { header: 'Amount COP', key: 'amountCop' },
      { header: 'Currency', key: 'currency' },
      { header: 'Method', key: 'paymentMethod' },
      { header: 'Reference', key: 'transactionReference' },
      { header: 'Status', key: 'status' },
      { header: 'Payment Date', key: 'paymentDate' },
    ],
    rows: payments.map((payment) => ({
      ...payment.toJSON(),
      user: `${payment.registration.user.firstName} ${payment.registration.user.lastName}`,
    })),
  });
});

const exportPapers = asyncHandler(async (req, res) => {
  const papers = await Paper.findAll({
    include: [{ association: 'registration', include: ['user'] }],
  });

  await exportData({
    res,
    fileName: 'papers.xlsx',
    sheetName: 'Papers',
    columns: [
      { header: 'ID', key: 'id' },
      { header: 'Registration ID', key: 'registrationId' },
      { header: 'User', key: 'user' },
      { header: 'Title', key: 'title' },
      { header: 'Paper Code', key: 'paperCode' },
      { header: 'Status', key: 'status' },
      { header: 'Extra Charge', key: 'extraChargeAmount' },
      { header: 'Created At', key: 'createdAt' },
    ],
    rows: papers.map((paper) => ({
      ...paper.toJSON(),
      user: `${paper.registration.user.firstName} ${paper.registration.user.lastName}`,
    })),
  });
});

const listEventEditions = asyncHandler(async (req, res) => {
  const eventEditions = await EventEdition.findAll({ order: [['year', 'DESC']] });
  return sendSuccess(res, {
    message: "Conference editions retrieved successfully.",
    data: { eventEditions },
  });
});

const listCountries = asyncHandler(async (req, res) => {
  const countries = await Country.findAll({ order: [['name', 'ASC']] });
  return sendSuccess(res, {
    message: "Countries retrieved successfully.",
    data: { countries },
  });
});

const listDollarRates = asyncHandler(async (req, res) => {
  const rates = await DollarRate.findAll({ order: [['effectiveDate', 'DESC']] });
  return sendSuccess(res, {
    message: "Exchange rates retrieved successfully.",
    data: { rates },
  });
});

const listCustomFields = asyncHandler(async (req, res) => {
  const where = {};
  if (req.query.eventEditionId) {
    where.eventEditionId = Number(req.query.eventEditionId);
  }
  if (req.query.appliesTo) {
    where.appliesTo = req.query.appliesTo;
  }

  const customFields = await CustomField.findAll({
    where,
    include: ['eventEdition'],
    order: [['displayOrder', 'ASC'], ['id', 'ASC']],
  });
  return sendSuccess(res, {
    message: "Custom fields retrieved successfully.",
    data: { customFields },
  });
});

const createCustomField = asyncHandler(async (req, res) => {
  const customField = await CustomField.create(req.body);
  await createAuditLog({
    userId: req.user.id,
    action: 'create',
    entity: 'customField',
    entityId: customField.id,
    newValue: customField.toJSON(),
  });
  return sendSuccess(res, {
    statusCode: 201,
    message: "Custom field created successfully.",
    data: { customField },
  });
});

const updateCustomField = asyncHandler(async (req, res) => {
  const customField = await CustomField.findByPk(req.params.id);
  if (!customField) {
    return sendError(res, {
      statusCode: 404,
      message: "Custom field not found.",
    });
  }

  const oldValue = customField.toJSON();
  await customField.update(req.body);
  await createAuditLog({
    userId: req.user.id,
    action: 'update',
    entity: 'customField',
    entityId: customField.id,
    oldValue,
    newValue: customField.toJSON(),
  });

  return sendSuccess(res, {
    message: "Custom field updated successfully.",
    data: { customField },
  });
});

module.exports = {
  listUsers,
  getUserRegistrationDetails,
  listRegistrations,
  listPayments,
  listPapers,
  getDashboard,
  getDashboardSummary,
  getDashboardRecentActivity,
  createPricingRule,
  updatePricingRule,
  updateUserActiveStatus,
  listPricingRules,
  exportUsers,
  exportRegistrations,
  exportPayments,
  exportPapers,
  listEventEditions,
  listCountries,
  listDollarRates,
  listCustomFields,
  createCustomField,
  updateCustomField,
};
