// 1. Import modules

const express = require('express');
const mongoose = require('mongoose'); 
const cors = require('cors'); // For allowing requests
require('dotenv').config(); 
const Clothing = require('./models/clothing');
const User = require('./models/User');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { GoogleGenerativeAI } = require('@google/generative-ai'); // For AI
const axios = require('axios');
const session = require('express-session');
const passport = require('./config/passport');

// 2. Create app
const app = express();
const PORT = 5000;

// 3. Add Middleware
app.use(express.json()); // To read JSON
app.use(cors({
  origin: 'http://localhost:3000',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
})); // To allow frontend requests with credentials
app.use('/uploads', express.static('uploads')); // To serve images

// Session middleware
app.use(session({
  secret: process.env.SESSION_SECRET || 'fallback_secret',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: false, // Set to true in production with HTTPS
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  },
  name: 'virtual-wardrobe.sid' // Custom session name
}));

// Passport middleware
app.use(passport.initialize());
app.use(passport.session());

// Ensure uploads directory exists
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// 4. Multer Configuration (for file uploads)
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOAD_DIR);
  },
  filename: function (req, file, cb) {
    cb(null, Date.now() + path.extname(file.originalname)); 
  }
});
const upload = multer({ storage: storage });

// 5. Initialize Gemini AI
let model;
let genAI;
try {
  if (!process.env.GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY is not set in .env file');
  } else {
    genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    // Try different model names in order of preference
    const modelNames = ['gemini-1.5-flash', 'gemini-pro', 'gemini-1.0-pro'];
    
    for (const modelName of modelNames) {
      try {
        model = genAI.getGenerativeModel({ model: modelName });
        console.log(`✅ Gemini AI initialized with model: ${modelName}`);
        break;
      } catch (err) {
        console.log(`❌ Failed to initialize ${modelName}:`, err.message);
      }
    }
    
    if (!model) {
      console.error('❌ Could not initialize any Gemini model');
    }
  }
} catch (err) {
  console.error('Error initializing Gemini AI:', err.message);
}

// 6. Connect to MongoDB
const sanitizeMongoUri = (rawUri = '') => {
  if (!rawUri) return rawUri;

  let uri = rawUri.trim();

  if (uri.startsWith('MONGO_URI=')) {
    console.warn('⚠️  Detected duplicated "MONGO_URI=" prefix in the environment variable. Cleaning it up.');
    uri = uri.replace(/^MONGO_URI=/, '');
  }

  const protocolMatch = uri.match(/^(mongodb(?:\+srv)?:\/\/)/i);
  if (!protocolMatch) {
    return uri;
  }

  const protocol = protocolMatch[1];
  const rest = uri.slice(protocol.length);
  const atIndex = rest.lastIndexOf('@');
  if (atIndex === -1) {
    return uri;
  }

  const authPart = rest.slice(0, atIndex);
  const hostPart = rest.slice(atIndex + 1);
  const colonIndex = authPart.indexOf(':');
  if (colonIndex === -1) {
    return uri;
  }

  const username = authPart.slice(0, colonIndex);
  const password = authPart.slice(colonIndex + 1);

  if (!password || !password.includes('@')) {
    return uri;
  }

  console.warn('⚠️  Mongo password contains "@". Encoding automatically for a valid connection string.');
  const encodedPassword = encodeURIComponent(password);
  return `${protocol}${username}:${encodedPassword}@${hostPart}`;
};

const dbURI = sanitizeMongoUri(process.env.MONGO_URI);
if (!dbURI) {
  console.warn('⚠️  MONGO_URI is not set. Running in dev mode with in-memory storage only.');
} else {
  mongoose.connect(dbURI, {
    serverSelectionTimeoutMS: 5000, // Timeout after 5s instead of 10s
  })
    .then(() => console.log('MongoDB connected successfully!'))
    .catch((err) => {
      console.log('MongoDB connection error:', err);
      console.log('Server will continue running, but database features will be limited');
    });
}

// 7. Create All API Routes
app.get('/', (req, res) => {
  res.send('Hello from your Wardrobe API!');
});

// Test Google OAuth configuration
app.get('/test-google-config', (req, res) => {
  res.json({
    clientId: process.env.GOOGLE_CLIENT_ID ? 'Set' : 'Missing',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET ? 'Set' : 'Missing',
    redirectUri: 'http://localhost:5000/auth/google/callback'
  });
});

// Test Gemini API configuration
app.get('/test-gemini', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.json({
        status: 'error',
        message: 'GEMINI_API_KEY is not set in .env file',
        hint: 'Add GEMINI_API_KEY=your_key_here to your .env file'
      });
    }
    
    if (!model) {
      return res.json({
        status: 'error',
        message: 'Gemini model not initialized',
        hint: 'Check if your API key is valid'
      });
    }
    
    // Test with a simple prompt
    console.log('Testing Gemini API...');
    const result = await model.generateContent('Say hello in one word');
    const response = await result.response;
    const text = response.text();
    
    res.json({
      status: 'success',
      message: 'Gemini API is working perfectly!',
      testResponse: text,
      apiKeyPresent: true,
      modelInitialized: true
    });
  } catch (err) {
    console.error('Gemini test error:', err);
    res.json({
      status: 'error',
      message: err.message,
      details: err.toString(),
      hint: 'Your API key might be invalid or expired. Get a new one from https://makersuite.google.com/app/apikey'
    });
  }
});

// Authentication Routes

// Signup route
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const bcrypt = require('bcryptjs');

    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      // Use temporary storage
      console.log('Using temporary user storage (MongoDB not connected)');
      
      // Check if user already exists in temp storage
      const existingUser = tempUsersStorage.find(u => u.email === email);
      if (existingUser) {
        return res.status(400).json({ 
          success: false,
          message: 'Email already registered. Please login instead.' 
        });
      }

      // Hash password
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password, salt);

      // Create temp user
      const newUser = {
        _id: `temp_user_${tempUserIdCounter++}`,
        name,
        email,
        password: hashedPassword,
        provider: 'local',
        createdAt: new Date()
      };

      tempUsersStorage.push(newUser);
      global.tempUsersStorage = tempUsersStorage; // Update global reference
      console.log('Temp user created:', email, 'Name:', name);

      // Log the user in
      req.login(newUser, (err) => {
        if (err) {
          return res.status(500).json({ 
            success: false,
            message: 'Account created but login failed. Please try logging in.' 
          });
        }
        
        res.json({ 
          success: true,
          user: {
            id: newUser._id,
            name: newUser.name,
            email: newUser.email,
            provider: newUser.provider
          }
        });
      });
      return;
    }

    // Use MongoDB if connected
    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ 
        success: false,
        message: 'Email already registered. Please login instead.' 
      });
    }

    // Create new user
    const newUser = new User({
      name,
      email,
      password,
      provider: 'local'
    });

    await newUser.save();

    // Log the user in
    req.login(newUser, (err) => {
      if (err) {
        return res.status(500).json({ 
          success: false,
          message: 'Account created but login failed. Please try logging in.' 
        });
      }
      
      res.json({ 
        success: true,
        user: {
          id: newUser._id,
          name: newUser.name,
          email: newUser.email,
          provider: newUser.provider
        }
      });
    });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ 
      success: false,
      message: 'Error creating account. Please try again.' 
    });
  }
});

// Login route
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const bcrypt = require('bcryptjs');

    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      // Use temporary storage
      console.log('Using temporary user storage for login (MongoDB not connected)');
      
      // Find user in temp storage
      const user = tempUsersStorage.find(u => u.email === email && u.provider === 'local');
      if (!user) {
        return res.status(401).json({ 
          success: false,
          message: 'Invalid email or password.' 
        });
      }

      // Check password
      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        return res.status(401).json({ 
          success: false,
          message: 'Invalid email or password.' 
        });
      }

      // Log the user in
      req.login(user, (err) => {
        if (err) {
          return res.status(500).json({ 
            success: false,
            message: 'Login failed. Please try again.' 
          });
        }
        
        res.json({ 
          success: true,
          user: {
            id: user._id,
            name: user.name,
            email: user.email,
            provider: user.provider
          }
        });
      });
      return;
    }

    // Use MongoDB if connected
    // Find user
    const user = await User.findOne({ email, provider: 'local' });
    if (!user) {
      return res.status(401).json({ 
        success: false,
        message: 'Invalid email or password.' 
      });
    }

    // Check password
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ 
        success: false,
        message: 'Invalid email or password.' 
      });
    }

    // Log the user in
    req.login(user, (err) => {
      if (err) {
        return res.status(500).json({ 
          success: false,
          message: 'Login failed. Please try again.' 
        });
      }
      
      res.json({ 
        success: true,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          provider: user.provider
        }
      });
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ 
      success: false,
      message: 'Error logging in. Please try again.' 
    });
  }
});

// Check if user is logged in
app.get('/api/auth/user', (req, res) => {
  console.log('Checking auth status, session:', req.session);
  console.log('User in request:', req.user);
  
  if (req.user) {
    res.json({ 
      isAuthenticated: true, 
      user: { 
        id: req.user._id || req.user.id, 
        name: req.user.name, 
        email: req.user.email,
        avatar: req.user.avatar,
        provider: req.user.provider
      } 
    });
  } else {
    res.json({ isAuthenticated: false });
  }
});

// Logout route
app.post('/api/auth/logout', (req, res) => {
  req.logout((err) => {
    if (err) { return res.status(500).json({ error: 'Logout failed' }); }
    res.json({ message: 'Logged out successfully' });
  });
});

// Google OAuth routes
app.get('/auth/google', passport.authenticate('google', { scope: ['profile', 'email'] }));

app.get('/auth/google/callback', 
  passport.authenticate('google', { failureRedirect: 'http://localhost:3000/login' }),
  (req, res) => {
    console.log('Google OAuth successful, user:', req.user);
    res.redirect('http://localhost:3000');
  }
);

// Temporary in-memory storage when MongoDB is not available
let tempClothesStorage = [];
let tempIdCounter = 1;

// Temporary user storage when MongoDB is not available
let tempUsersStorage = [];
let tempUserIdCounter = 1;

// Make temp storage globally accessible for passport
global.tempUsersStorage = tempUsersStorage;

// "CREATE" CLOTHING ROUTE (POST)
app.post('/api/clothes', upload.single('image'), async (req, res) => {
  try {
    const { name, category } = req.body;
    const imageUrl = req.file.path;
    
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      // Use temporary storage
      const newItem = {
        _id: `temp_${tempIdCounter++}`,
        name: name,
        category: category,
        imageUrl: imageUrl,
        wearCount: 0,
        createdAt: new Date()
      };
      tempClothesStorage.push(newItem);
      console.log('Item saved to temporary storage (MongoDB not connected)');
      return res.status(201).json(newItem);
    }
    
    // Use MongoDB if connected
    const newItem = new Clothing({
      name: name,
      category: category,
      imageUrl: imageUrl
    });
    const savedItem = await newItem.save();
    res.status(201).json(savedItem);
  } catch (err) {
    console.log('Error saving item:', err);
    res.status(500).json({ error: 'Something went wrong!' });
  }
});

// "READ ALL" CLOTHING ROUTE (GET)
app.get('/api/clothes', async (req, res) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      return res.status(200).json(tempClothesStorage); // Return temp storage
    }
    const allClothes = await Clothing.find({});
    res.status(200).json(allClothes);
  } catch (err) {
    console.log(err);
    res.status(200).json(tempClothesStorage); // Return temp storage on error
  }
});

// "WEAR ITEM" ROUTE (PUT)
app.put('/api/clothes/:id/wear', async (req, res) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      // Use temporary storage
      const item = tempClothesStorage.find(i => i._id === req.params.id);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      item.wearCount += 1;
      return res.status(200).json(item);
    }
    
    const item = await Clothing.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    item.wearCount += 1;
    const updatedItem = await item.save();
    res.status(200).json(updatedItem);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Something went wrong!' });
  }
});

// "CLEAN ITEM" ROUTE (PUT)
app.put('/api/clothes/:id/clean', async (req, res) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      // Use temporary storage
      const item = tempClothesStorage.find(i => i._id === req.params.id);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      item.wearCount = 0;
      return res.status(200).json(item);
    }
    
    const item = await Clothing.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    item.wearCount = 0;
    const updatedItem = await item.save();
    res.status(200).json(updatedItem);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Something went wrong!' });
  }
});
// --- (NEW) TEMPORARY TEST ROUTE ---
// This will list all models your API key can see
app.get('/api/test-ai', async (req, res) => {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${process.env.GEMINI_API_KEY}`;
    
    console.log("Calling Google to list models...");
    
    const response = await axios.get(url);
    
    console.log("SUCCESS! Here are your available models:");
    console.log(response.data.models);
    
    res.json(response.data.models);

  } catch (err) {
    console.log("--- ERROR LISTING MODELS ---");
    console.log(err.response ? err.response.data : err.message);
    res.status(500).json({ error: 'Failed to list models' });
  }
});
// ------------------------------------

// --- "AI OUTFIT" API ROUTE (POST) ---
const CATEGORY_GROUPS = {
  tops: ['topwear', 'top', 'shirt', 't-shirt', 'tee', 'blouse', 'sweater', 'hoodie', 'kurti'],
  bottoms: ['bottomwear', 'pant', 'pants', 'jeans', 'shorts', 'skirt', 'trousers', 'leggings'],
  layers: ['jacket', 'coat', 'outerwear', 'blazer', 'cardigan'],
  footwear: ['shoe', 'shoes', 'sneaker', 'boots', 'footwear'],
  accessories: ['accessory', 'hat', 'cap', 'watch', 'bag']
};

const normalizeCategory = (category = '') => category.trim().toLowerCase();
const pickRandom = (arr = []) => (arr.length ? arr[Math.floor(Math.random() * arr.length)] : null);

const buildOutfitFromWardrobe = (items = []) => {
  const grouped = items.reduce((acc, item) => {
    const normalized = normalizeCategory(item.category);
    const group = Object.entries(CATEGORY_GROUPS).find(([, synonyms]) => synonyms.includes(normalized))?.[0] || 'extras';
    acc[group] = acc[group] || [];
    acc[group].push(item);
    return acc;
  }, {});

  const outfit = [];
  const addUnique = (candidate) => {
    if (!candidate) return;
    const exists = outfit.some(sel => (sel._id || sel.id) === (candidate._id || candidate.id));
    if (!exists) {
      outfit.push(candidate);
    }
  };

  addUnique(pickRandom(grouped.tops));
  addUnique(pickRandom(grouped.bottoms));

  if (outfit.length < 2) {
    const priorityOrder = ['layers', 'footwear', 'accessories', 'extras', 'tops', 'bottoms'];
    for (const group of priorityOrder) {
      const bucket = grouped[group] || [];
      const candidate = bucket.find(item => !outfit.some(sel => (sel._id || sel.id) === (item._id || item.id)));
      if (candidate) {
        addUnique(candidate);
      }
      if (outfit.length === 2) break;
    }
  }

  if (outfit.length < 2) {
    const remaining = items.filter(item => !outfit.some(sel => (sel._id || sel.id) === (item._id || item.id)));
    if (remaining.length) {
      outfit.push(remaining[0]);
    }
  }

  return outfit.slice(0, 2);
};

app.post('/api/suggest-outfit', async (req, res) => {
  try {
    // Check if model is initialized
    if (!model) {
      return res.status(200).json({ 
        suggestion: "AI service is not available. Please check your GEMINI_API_KEY in the .env file and restart the server." 
      });
    }

    // 1. Get all the data from the React app
    const { weather, events, clothes } = req.body;
    
    console.log('Outfit suggestion request received');
    console.log('Weather:', weather);
    console.log('Events:', events);
    console.log('Clothes count:', clothes ? clothes.length : 0);

    // Check if we have clothes to suggest
    if (!clothes || clothes.length === 0) {
      return res.status(200).json({ 
        suggestion: "You don't have any clothes in your wardrobe yet! Add some items first to get outfit suggestions." 
      });
    }

    // 2. Create a detailed prompt for the AI
    const weatherInfo = weather ? `${weather.temperature}°C` : 'unknown';
    const eventsList = events && events.length > 0 ? events.map(e => e.summary).join(', ') : 'No special events';
    const clothesList = clothes.map(c => c.name).join(', ');
    
    const curatedItems = buildOutfitFromWardrobe(clothes, weather);
    const curatedList = curatedItems.map(c => `${c.name} (${c.category})`).join(', ');

    const prompt = `You are a personal fashion stylist. Based on the following information, suggest one complete outfit from the shortlisted wardrobe pieces.
      
Weather: ${weatherInfo}
Today's Events: ${eventsList}
Wardrobe Picks: ${curatedList || clothesList}
      
Suggest a concise outfit recommendation referencing only the provided wardrobe picks. Mention why it works for the weather/events.`;

    console.log('Sending prompt to AI...');

    // 3. Call the AI
    try {
      const result = await model.generateContent(prompt);
      const response = await result.response;
      const text = response.text();
      
      console.log('AI response received');
      
      const suggestedItems = curatedItems;
      
      // 4. Send the AI's text response back to React with images
      return res.status(200).json({ 
        suggestion: text,
        items: suggestedItems 
      });
    } catch (aiError) {
      console.error('AI generation error:', aiError.message);
      
      // Fallback: Create a simple suggestion without AI
      const fallbackItems = curatedItems;
      const suggestion = `Here's a suggested outfit for today:\n\n${fallbackItems.map(c => `• ${c.name} (${c.category})`).join('\n')}\n\nThis outfit should work well for ${weatherInfo} weather and your ${eventsList} schedule!`;
      
      return res.status(200).json({ 
        suggestion,
        items: fallbackItems 
      });
    }

  } catch (err) {
    console.error('Error in outfit suggestion:', err);
    
    // Ultimate fallback
    const fallbackItems = buildOutfitFromWardrobe(clothes, weather);
    const suggestion = `Here's a suggested outfit:\n\n${fallbackItems.map(c => `• ${c.name}`).join('\n')}`;
    
    res.status(200).json({ 
      suggestion,
      items: fallbackItems 
    });
  }
});
// ------------------------------------
// 8. Start the server
app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});