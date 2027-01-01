import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVdslUpgrade70M } from '../src/huawei-dsl-client.js';
import { extractFreeUnitQuota, parseBalanceEgp, parseOfferMetadata } from '../src/mywe-quota-client.js';
import { toFbbId } from '../src/wan-isp-config.js';

test('evaluateVdslUpgrade70M rejects lines below 55 Mbps or high attenuation', () => {
  const wan1 = evaluateVdslUpgrade70M({
    downMaxKbps: 45120,
    downCurrKbps: 32764,
    downSnrDb: 6.9,
    downAttenDb: 19.1,
    dslStatus: 'Up',
  });
  assert.equal(wan1.verdict, 'unsupported');
  assert.match(wan1.reasonAr, /45\.1 ميجا/);

  const wan2 = evaluateVdslUpgrade70M({
    downMaxKbps: 38036,
    downCurrKbps: 33071,
    downSnrDb: 7.2,
    downAttenDb: 18.2,
    dslStatus: 'Up',
  });
  assert.equal(wan2.verdict, 'unsupported');
  assert.match(wan2.reasonAr, /38\.0 ميجا/);
});

test('evaluateVdslUpgrade70M distinguishes marginal vs supported lines', () => {
  const marginal = evaluateVdslUpgrade70M({
    downMaxKbps: 64000,
    downCurrKbps: 33000,
    downSnrDb: 9.5,
    downAttenDb: 13.0,
    dslStatus: 'Up',
  });
  assert.equal(marginal.verdict, 'marginal');

  const ok = evaluateVdslUpgrade70M({
    downMaxKbps: 88500,
    downCurrKbps: 33000,
    downSnrDb: 14.2,
    downAttenDb: 9.4,
    dslStatus: 'Up',
  });
  assert.equal(ok.verdict, 'supported');
});

test('toFbbId converts Cairo landline to WE FBB identifier', () => {
  assert.equal(toFbbId('0222340462'), 'FBB222340462');
  assert.equal(toFbbId('0222340470'), 'FBB222340470');
});

test('extractFreeUnitQuota parses WE freeUnitBeanDetailList and filters dead zero buckets', () => {
  const fu = extractFreeUnitQuota({
    body: [
      {
        tabName: 'Home Internet',
        measureUnit: '1109',
        freeUnitBeanDetailList: [
          {
            initialAmount: 1500.0,
            currentAmount: 214.06,
            measureUnit: '1109',
            effectiveTime: 1796567352000,
            expireTime: 1799100000000,
            originType: 'Main Quota',
            remainingDaysForRenewal: 3,
          },
          {
            initialAmount: 52.0,
            currentAmount: 0.0,
            measureUnit: '1109',
            effectiveTime: 1690560946000,
            expireTime: 2114373600000,
            originType: 'Main Quota',
            remainingDaysForRenewal: 3652,
          },
          {
            initialAmount: 200.0,
            currentAmount: 200.0,
            measureUnit: '1109',
            effectiveTime: 1796732558000,
            expireTime: 1799272800000,
            originType: 'Free Extra Quota',
            remainingDaysForRenewal: 5,
          },
        ],
      },
    ],
  });
  assert.equal(fu.totalGb, 1700);
  assert.equal(fu.remainingGb, 414.06);
  assert.equal(fu.extraGb, 200);
  assert.equal(fu.renewalTs, 1799100000000);
  assert.equal(fu.remainingDays, 3);
});

test('parseBalanceEgp and parseOfferMetadata scale WE 1/10000 EGP units', () => {
  assert.equal(
    parseBalanceEgp({
      body: { balanceInfo: [{ balanceType: 'C_MAIN_ACCOUNT', totalAmount: '853374' }] },
    }),
    85.34,
  );
  const meta = parseOfferMetadata({
    body: {
      offeringList: [
        {
          main: true,
          mainOfferingId: '460476588',
          offerEnName: 'Super speed 2- (1500GB)',
          price: 16500000,
          renewalDate: 1799100000000,
          remainingDaysForRenewal: 4,
          property: [
            { id: 'C_O_DOWNLOAD_RATE_NORMAL', value: '30720' },
            { id: 'C_O_Limited_QUOTA', value: '1500' },
          ],
        },
      ],
    },
  });
  assert.equal(meta.planSpeedMbps, 30);
  assert.equal(meta.planQuotaGb, 1500);
  assert.equal(meta.renewalCostEgp, 1650);
});

test('extractFreeUnitQuota extracts WE GOLD 2300 Home Internet (tabId 7, MB unit 1108) and ignores Minutes/Mobile tabs', () => {
  const fu = extractFreeUnitQuota({
    body: [
      {
        tabId: '1',
        freeUnitType: 'VOICE_CALLS_USAGE_POSTPAID',
        measureUnit: '1004',
        freeUnitBeanDetailList: [{ initialAmount: 10000, currentAmount: 10000, measureUnit: '1004' }],
      },
      {
        tabId: '2',
        freeUnitType: 'MOBILE_INTERNET_USAGE_POSTPAID',
        measureUnit: '1108',
        freeUnitBeanDetailList: [{ initialAmount: 133120, currentAmount: 133112, measureUnit: '1108' }],
      },
      {
        tabId: '7',
        freeUnitType: 'ADSL_USAGE_POSTPAID',
        tabName: 'Home Internet',
        measureUnit: '1108',
        freeUnitBeanDetailList: [
          {
            initialAmount: 1536000.0,
            currentAmount: 1533993.94,
            measureUnit: '1108',
            effectiveTime: 1798754400000,
            expireTime: 1801432800000,
            originType: 'Main Quota',
            remainingDaysForRenewal: 30,
          },
        ],
      },
    ],
  });
  assert.equal(fu.totalGb, 1500);
  assert.equal(fu.remainingGb, 1498.04);
  assert.equal(fu.usedGb, 1.96);
});
