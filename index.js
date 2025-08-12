const functions = require("firebase-functions");
const admin = require("firebase-admin");
const fetch = require("node-fetch");

admin.initializeApp();
const db = admin.firestore();

// 전문가 자료 기반으로 업데이트된 시스템 추천값
const defaultSetpoints = {
    initial: { day: { temp_min: 25, temp_max: 27, vpd_min: 0.4, vpd_max: 0.6, humidity_min: 75, humidity_max: 85 }, night: { temp_min: 10, temp_max: 10, vpd_min: 0.4, vpd_max: 0.6, humidity_min: 75, humidity_max: 85 } },
    flower_bud: { day: { temp_min: 25, temp_max: 26, vpd_min: 0.6, vpd_max: 0.8, humidity_min: 70, humidity_max: 80 }, night: { temp_min: 8, temp_max: 10, vpd_min: 0.6, vpd_max: 0.8, humidity_min: 70, humidity_max: 80 } },
    flowering: { day: { temp_min: 18, temp_max: 22, vpd_min: 0.8, vpd_max: 1.1, humidity_min: 60, humidity_max: 75 }, night: { temp_min: 5, temp_max: 8, vpd_min: 0.8, vpd_max: 1.1, humidity_min: 60, humidity_max: 75 } },
    fruit_growth: { day: { temp_min: 20, temp_max: 23, vpd_min: 0.7, vpd_max: 1.0, humidity_min: 65, humidity_max: 75 }, night: { temp_min: 7, temp_max: 9, vpd_min: 0.7, vpd_max: 1.0, humidity_min: 65, humidity_max: 75 } },
    harvesting: { day: { temp_min: 20, temp_max: 23, vpd_min: 0.7, vpd_max: 1.0, humidity_min: 65, humidity_max: 75 }, night: { temp_min: 7, temp_max: 9, vpd_min: 0.2, vpd_max: 0.4, humidity_min: 70, humidity_max: 80 } }
};

exports.registerUser = functions.https.onCall(async (data, context) => {
    const { name, email, password, lat, lon } = data;
    if (!name || !email || !password || !lat || !lon) {
        throw new functions.https.HttpsError('invalid-argument', '모든 필드를 입력해야 합니다.');
    }
    try {
        const usersSnapshot = await db.collection("users").limit(1).get();
        const isFirstUser = usersSnapshot.empty;
        const role = isFirstUser ? 'admin' : 'user';
        const status = isFirstUser ? 'approved' : 'pending';
        const userRecord = await admin.auth().createUser({ email, password, displayName: name });
        const uid = userRecord.uid;
        await db.collection('users').doc(uid).set({ name, email, latitude: parseFloat(lat), longitude: parseFloat(lon), role, status, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        
        const batch = db.batch();
        for (let i = 1; i <= 3; i++) {
            const greenhouseRef = db.collection('users').doc(uid).collection('greenhouses').doc(String(i));
            batch.set(greenhouseRef, {
                name: `온실 ${i}`,
                plantingDate: new Date().toISOString().split('T')[0],
                sensorData: { temp: 25, rootTemp: 22, humidity: 60, dewPoint: 15.6, vpd: 1.17, co2: 400, isDay: true },
                controlState: { 
                    activeMode: 'manual', 
                    manualSettings: {}, 
                    useExpertSettings: false,
                    jojoGaonRules: [],
                    leaf_temp_safety_margin: 2.0 // 결로 방지 민감도 기본값
                },
                devices: {
                    fan: '배기팬',
                    circulation_fan: '순환팬',
                    mist: '미스트',
                    dehumidifier: '제습기',
                    heater: '난방기'
                }
            });
        }
        await batch.commit();
        return { status: 'success', userStatus: status };
    } catch (error) {
        console.error("회원가입 처리 중 오류 발생:", error);
        throw new functions.https.HttpsError('internal', '사용자 생성에 실패했습니다.', error.message);
    }
});

exports.runAutomation = functions.pubsub.schedule("every 1 minutes").onRun(async (context) => {
    const usersSnapshot = await db.collection("users").where("status", "==", "approved").get();
    if (usersSnapshot.empty) { return null; }
    const promises = usersSnapshot.docs.map(doc => controlGreenhousesForUser(doc.id, doc.data()));
    await Promise.all(promises);
    console.log("모든 사용자의 온실 자동 제어 작업이 완료되었습니다.");
    return null;
});

async function controlGreenhousesForUser(userId, user) {
    const { latitude, longitude } = user;
    if (!latitude || !longitude) { return; }
    const astroData = await getAstroData(latitude, longitude);
    const isDay = checkIsDay(astroData);
    const greenhousesSnapshot = await db.collection("users").doc(userId).collection("greenhouses").get();
    if (greenhousesSnapshot.empty) return;

    const controlPromises = greenhousesSnapshot.docs.map(async (doc) => {
        const greenhouseData = doc.data();
        const docRef = doc.ref;
        const newSensorData = simulateSensorData(greenhouseData.sensorData);
        newSensorData.isDay = isDay;
        await docRef.update({ sensorData: newSensorData });
        
        const activeMode = greenhouseData.controlState?.activeMode;
        if (activeMode === 'auto') {
            await runAutoMode(docRef, greenhouseData, newSensorData, isDay, astroData);
        }
    });
    await Promise.all(controlPromises);
}

async function runAutoMode(docRef, greenhouseData, currentSensorData, isDay, astroData) {
    const controlState = greenhouseData.controlState || {};
    const useExpertSettings = controlState.useExpertSettings || false;
    
    const growthStage = getGrowthStage(greenhouseData.plantingDate);
    const setpoints = useExpertSettings && greenhouseData.expertSettings && Object.keys(greenhouseData.expertSettings).length > 0 ? greenhouseData.expertSettings : defaultSetpoints;
    
    let target = setpoints[growthStage]?.[isDay ? 'day' : 'night'];

    if (!target || target.temp_min === undefined) {
        console.log(`목표 설정값을 찾을 수 없습니다: ${growthStage}, ${isDay ? 'day' : 'night'}`);
        return;
    }

    const { temp: currentTemp, humidity: currentHumidity } = currentSensorData;
    const currentVPD = calculateVPD(currentTemp, currentHumidity);
    const newControlState = { ...controlState.manualSettings };

    // 1. 일반 온도 및 습도 제어 (난방기, 배기팬, 미스트, 제습기)
    let jojoGaonActive = false;
    if (!isDay && astroData && controlState.jojoGaonRules && controlState.jojoGaonRules.length > 0) {
        const now = new Date();
        const sunrise = new Date(astroData.sunrise);
        
        controlState.jojoGaonRules.forEach(rule => {
            const startTime = new Date(sunrise.getTime() - rule.timeBeforeSunrise * 60 * 60 * 1000);
            if (now >= startTime && now < sunrise) {
                jojoGaonActive = true;
                if (currentTemp < rule.targetTemp) newControlState.heater = true;
                else newControlState.heater = false;
            }
        });
    }

    if (!jojoGaonActive) {
        if (currentTemp > target.temp_max) { newControlState.fan = true; newControlState.heater = false; } 
        else if (currentTemp < target.temp_min) { newControlState.fan = false; newControlState.heater = true; }
        else { newControlState.fan = false; newControlState.heater = false; }
    }

    if (currentVPD > target.vpd_max) { newControlState.mist = true; newControlState.dehumidifier = false; }
    else if (currentVPD < target.vpd_min) { newControlState.mist = false; newControlState.dehumidifier = true; }
    else { newControlState.mist = false; newControlState.dehumidifier = false; }

    // 2. 순환팬 제어 로직 (우선순위 적용)
    let circulationFanOn = false; // 기본 OFF

    // 우선순위 4: 기본 공기 순환 (HAF) - 일단 ON으로 설정
    circulationFanOn = true;

    // 우선순위 2: 장비 연동
    if (newControlState.heater) circulationFanOn = true; // 난방 시 순환
    if (newControlState.fan) circulationFanOn = false; // 배기 시 정지

    // 우선순위 1: 결로 방지 (가장 중요)
    const safetyMargin = controlState.leaf_temp_safety_margin ?? 2.0;
    const estimatedLeafTemp = currentTemp - safetyMargin;
    const dewPoint = calculateDewPoint(currentTemp, currentHumidity);
    if (estimatedLeafTemp <= dewPoint) {
        circulationFanOn = true; // 결로 위험 시 무조건 작동
    }
    
    newControlState.circulation_fan = circulationFanOn;
    
    await docRef.update({ 'controlState.manualSettings': newControlState });
}

function simulateSensorData(lastData = {}) {
    const temp = (lastData.temp || 25) + (Math.random() - 0.5) * 0.5;
    const rootTemp = (lastData.rootTemp || 22) + (Math.random() - 0.5) * 0.2;
    const humidity = Math.max(20, Math.min(100, (lastData.humidity || 60) + (Math.random() - 0.5) * 2.0));
    const co2 = (lastData.co2 || 400) + (Math.random() - 0.5) * 10;
    const dewPoint = calculateDewPoint(temp, humidity);
    const vpd = calculateVPD(temp, humidity);
    return { temp, rootTemp, humidity, co2, dewPoint, vpd };
}

function calculateDewPoint(t, rh) { 
    const a = 17.27; 
    const b = 237.7; 
    const gamma = (a * t) / (b + t) + Math.log(rh / 100.0);
    return (b * gamma) / (a - gamma);
}
function calculateVPD(t, rh) { 
    const svp = 0.6108 * Math.exp((17.27 * t) / (t + 237.3));
    return svp * (1 - rh / 100);
}
function getGrowthStage(dateStr) { 
    if (!dateStr) return 'harvesting'; 
    const diff = (new Date() - new Date(dateStr)) / 864e5; 
    if (diff <= 15) return 'initial';
    if (diff <= 25) return 'flower_bud';
    if (diff <= 40) return 'flowering';
    if (diff <= 60) return 'fruit_growth';
    return 'harvesting';
}
function getDefaultSetpoints() { return defaultSetpoints; }
async function getAstroData(lat, lng) { 
    try { 
        const r = await fetch(`https://api.sunrise-sunset.org/json?lat=${lat}&lng=${lng}&formatted=0`); 
        const d = await r.json(); 
        return d.status === 'OK' ? d.results : null; 
    } catch (e) { 
        console.error("천문 API 호출 오류:", e);
        return null; 
    } 
}
function checkIsDay(astroData) { 
    if (!astroData) return true; 
    const now = Date.now();
    const sunrise = new Date(astroData.sunrise).getTime();
    const sunset = new Date(astroData.sunset).getTime();
    return now > sunrise && now < sunset; 
}
