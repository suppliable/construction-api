'use strict';

// The store gate exists in TWO places: /config/warehouse-status decides what the
// app shows, and checkout decides whether an order is accepted. They have to
// agree. A platform held open by `store_open_platforms` that was shown an open
// store and then refused at checkout is worse off than one simply told the shop
// is shut — so this covers the checkout half.
jest.mock('../../utils/firebaseAdmin', () => ({
  firestore: jest.fn(), auth: jest.fn(), database: jest.fn(),
}));
jest.mock('../firestoreService', () => ({
  getCustomer: jest.fn(), getAddressById: jest.fn(), saveOrder: jest.fn(),
  getSettings: jest.fn(), getOrderById: jest.fn(), updateOrder: jest.fn(),
}));
jest.mock('../../repositories/checkoutSessionRepository', () => ({
  getCheckoutSession: jest.fn(), deleteCheckoutSession: jest.fn(),
}));
jest.mock('../remoteConfigService', () => ({ getString: jest.fn(), getNumber: jest.fn() }));
jest.mock('../../data/cart', () => ({ getCart: jest.fn(), saveCart: jest.fn() }));
jest.mock('../productService', () => ({ getProductById: jest.fn() }));
jest.mock('../../cache/invalidate', () => ({ invalidateOrder: jest.fn() }));
jest.mock('../deliveryService', () => ({ isFreeDeliveryEligible: jest.fn() }));
jest.mock('../slackService', () => ({
  postNewOrder: jest.fn(), updateOrderPaymentStatus: jest.fn(),
  notifyPaymentFailed: jest.fn(), cardStateFromRaw: jest.fn(),
}));
jest.mock('../realtimeDBService', () => ({ syncLiveOrder: jest.fn() }));

const { getSettings } = require('../firestoreService');
const { getCart } = require('../../data/cart');
const remoteConfig = require('../remoteConfigService');
const { buildCartData } = require('../orderService');

// An empty cart is the next check after the store gate, so CART_EMPTY is proof
// the request got PAST the gate — without needing a whole priced basket.
const PAST_THE_GATE = 'CART_EMPTY';

describe('checkout while the store is manually closed', () => {
  const rc = (values = {}) => {
    remoteConfig.getString.mockImplementation(async (key, fallback) =>
      (key in values ? values[key] : fallback));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    rc();
    getSettings.mockResolvedValue({ warehouseOpen: false, warehouseClosedMessage: 'Shut.' });
    getCart.mockResolvedValue({ items: [] });
  });

  test('an ordinary client is refused', async () => {
    await expect(buildCartData('u1', 'a1', null)).rejects.toMatchObject({ message: 'Shut.' });
  });

  test('a platform on store_open_platforms can still order', async () => {
    rc({ store_open_platforms: 'ios' });
    await expect(buildCartData('u1', 'a1', null, { platform: 'ios' }))
      .rejects.toMatchObject({ code: PAST_THE_GATE });
  });

  test('a platform NOT on the list is refused', async () => {
    rc({ store_open_platforms: 'ios' });
    await expect(buildCartData('u1', 'a1', null, { platform: 'android' }))
      .rejects.toMatchObject({ message: 'Shut.' });
  });

  test('an expired override is refused', async () => {
    rc({ store_open_platforms: 'ios', store_open_until: '2020-01-01' });
    await expect(buildCartData('u1', 'a1', null, { platform: 'ios' }))
      .rejects.toMatchObject({ message: 'Shut.' });
  });

  // The legacy key was only ever an exemption from the SCHEDULE; checkout
  // blocks on the manual flag, which that key does not touch.
  test('the legacy schedule exemption does not get past the kill-switch', async () => {
    rc({ schedule_exempt_platforms: 'ios' });
    await expect(buildCartData('u1', 'a1', null, { platform: 'ios' }))
      .rejects.toMatchObject({ message: 'Shut.' });
  });

  test('an open store reads no config at all', async () => {
    getSettings.mockResolvedValue({});
    await expect(buildCartData('u1', 'a1', null, { platform: 'ios' }))
      .rejects.toMatchObject({ code: PAST_THE_GATE });
    expect(remoteConfig.getString).not.toHaveBeenCalled();
  });
});
