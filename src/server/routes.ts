import { Router, Request, Response, NextFunction } from 'express';
import { query, queryOne, run, transaction } from './db';
import {
  getMachineState,
  startConveyor,
  stopConveyor,
  pauseConveyor,
  emergencyStop,
  simulateFault,
  triggerIr1Sensor,
  processCameraQrScan,
  triggerIr3Sensor,
  executeRobotSort,
  ensureOrderHardwareRecord,
  getTrashCount,
  machineState
} from './hardware-simulator';
import {
  buildOrderQrPayload,
  resolveDestinationBin,
  getServoAngleForBin
} from '../shared/lib/sortingPipeline';
import {
  hashPassword,
  verifyPassword,
  generateToken,
  extractUserFromRequest,
  loginRateLimiter,
  AuthenticatedRequest
} from './auth';
import { transitionOrderStatus, isValidTransition } from './orderStateMachine';
import { Server as SocketIOServer } from 'socket.io';

const DEVICE_TOKEN = process.env.DEVICE_TOKEN || 'parcelflow-esp32-dev-token';

export function createApiRouter(io: SocketIOServer) {
  const router = Router();

  // Helper middleware for protected routes
  const requireUser = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = extractUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    req.user = user;
    next();
  };

  const requireStaff = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = extractUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (user.role !== 'operator' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Warehouse operator or admin role required.' });
    }
    req.user = user;
    next();
  };

  const requireAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = extractUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Admin role required.' });
    }
    req.user = user;
    next();
  };

  // Helper to optionally resolve user without blocking
  const optionalUser = (req: Request) => {
    return extractUserFromRequest(req);
  };

  // Allows either logged-in Operator/Admin OR ESP32 device with x-device-token
  const requireStaffOrDevice = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const devToken = (req.headers['x-device-token'] as string) || (req.query.deviceToken as string);
    if (devToken && devToken === DEVICE_TOKEN) {
      req.user = { id: 'esp32-device', email: 'esp32@parcelflow.local', role: 'operator', name: 'ESP32 Controller' };
      return next();
    }
    const user = extractUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication or valid x-device-token required.' });
    }
    if (user.role !== 'operator' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Warehouse operator, admin, or device token required.' });
    }
    req.user = user;
    next();
  };

  // ==========================================
  // AUTH
  // ==========================================
  router.post('/auth/login', loginRateLimiter(15, 60 * 1000), (req: Request, res: Response) => {
    const { email, password } = req.body;
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const altEmail = cleanEmail.endsWith('@parcelflow.com')
      ? cleanEmail.replace('@parcelflow.com', '@parcelflow.demo')
      : cleanEmail.endsWith('@parcelflow.demo')
        ? cleanEmail.replace('@parcelflow.demo', '@parcelflow.com')
        : cleanEmail;

    const user = queryOne<{
      id: string;
      name: string;
      email: string;
      role: 'customer' | 'operator' | 'admin';
      phone: string;
      password_hash: string;
    }>('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(email) = ?', [cleanEmail, altEmail]);

    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const isValid = verifyPassword(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // If password was verified using legacy format, upgrade stored hash
    if (!user.password_hash.includes(':')) {
      const newHash = hashPassword(password);
      run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);
    }

    const { password_hash, ...safeUser } = user;
    if (cleanEmail.includes('@parcelflow.com')) {
      safeUser.email = cleanEmail;
    }

    const token = generateToken(safeUser);

    return res.json({
      user: safeUser,
      token
    });
  });

  router.post('/auth/register', (req: Request, res: Response) => {
    const { name, email, password, phone } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const existing = queryOne('SELECT id FROM users WHERE LOWER(email) = ?', [cleanEmail]);
    if (existing) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    const id = `usr-${Date.now()}`;
    const hashedPassword = hashPassword(password);
    run(
      "INSERT INTO users (id, name, email, password_hash, role, phone) VALUES (?, ?, ?, ?, 'customer', ?)",
      [id, name.trim(), cleanEmail, hashedPassword, phone || '']
    );

    // Default address in Pune
    run(
      `INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, is_default)
      VALUES (?, ?, 'Home', ?, ?, 'Flat 101, Green Valley', 'FC Road', 'Pune', 'Maharashtra', '411005', 1)`,
      [`addr-${Date.now()}`, id, name.trim(), phone || '']
    );

    const safeUser = { id, name: name.trim(), email: cleanEmail, role: 'customer' as const, phone: phone || '' };
    const token = generateToken(safeUser);

    return res.json({
      user: safeUser,
      token
    });
  });

  router.post('/auth/logout', (_req: Request, res: Response) => {
    return res.json({ success: true, message: 'Logged out successfully' });
  });

  router.get('/auth/me', (req: Request, res: Response) => {
    const user = extractUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const fullUser = queryOne('SELECT id, name, email, role, phone, created_at FROM users WHERE id = ?', [user.id]);
    return res.json({ user: fullUser || user });
  });

  // ==========================================
  // CATALOG & PRODUCTS
  // ==========================================
  router.get(['/catalog/categories', '/categories'], (_req: Request, res: Response) => {
    const categories = query('SELECT * FROM categories ORDER BY name ASC');
    return res.json(categories);
  });

  const getProductsHandler = (req: Request, res: Response) => {
    const { category, search, minPrice, maxPrice, minRating, inStock, sort } = req.query;

    let sql = `
      SELECT p.*, c.name as category_name, c.slug as category_slug, inv.stock_quantity
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (category && category !== 'all') {
      sql += ` AND (c.slug = ? OR c.id = ?)`;
      params.push(category, category);
    }

    if (search) {
      sql += ` AND (p.name LIKE ? OR p.description LIKE ? OR c.name LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term);
    }

    if (minPrice) {
      sql += ` AND p.price >= ?`;
      params.push(Number(minPrice));
    }

    if (maxPrice) {
      sql += ` AND p.price <= ?`;
      params.push(Number(maxPrice));
    }

    if (minRating) {
      sql += ` AND p.rating >= ?`;
      params.push(Number(minRating));
    }

    if (inStock === 'true') {
      sql += ` AND inv.stock_quantity > 0`;
    }

    if (sort === 'price_asc') {
      sql += ` ORDER BY p.price ASC`;
    } else if (sort === 'price_desc') {
      sql += ` ORDER BY p.price DESC`;
    } else if (sort === 'rating_desc') {
      sql += ` ORDER BY p.rating DESC`;
    } else {
      sql += ` ORDER BY p.created_at DESC`;
    }

    const products = query(sql, params);
    return res.json(products);
  };

  router.get('/catalog/products', getProductsHandler);
  router.get('/products', getProductsHandler);

  const getProductByIdHandler = (req: Request, res: Response) => {
    const { id } = req.params;
    const product = queryOne(
      `
      SELECT p.*, c.name as category_name, c.slug as category_slug, inv.stock_quantity, inv.low_stock_threshold
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE p.id = ?
    `,
      [id]
    );

    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const reviews = query('SELECT * FROM reviews WHERE product_id = ? ORDER BY created_at DESC', [id]);
    const related = query(
      `
      SELECT p.*, inv.stock_quantity
      FROM products p
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE p.category_id = ? AND p.id != ?
      LIMIT 4
    `,
      [product.category_id, id]
    );

    return res.json({ product, reviews, related });
  };

  router.get('/catalog/products/:id', getProductByIdHandler);
  router.get('/products/:id', getProductByIdHandler);

  router.post('/catalog/reviews', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { productId, rating, comment } = req.body;
    const user = req.user!;

    if (!productId || rating === undefined) {
      return res.status(400).json({ error: 'Product ID and rating are required' });
    }

    const revId = `rev-${Date.now()}`;
    run(
      `INSERT INTO reviews (id, product_id, customer_id, customer_name, rating, comment) VALUES (?, ?, ?, ?, ?, ?)`,
      [revId, productId, user.id, user.name, Number(rating), comment || '']
    );

    const stats = queryOne<{ avgRating: number; count: number }>(
      'SELECT AVG(rating) as avgRating, COUNT(*) as count FROM reviews WHERE product_id = ?',
      [productId]
    );
    if (stats) {
      const avg = Math.round((stats.avgRating || rating) * 10) / 10;
      run('UPDATE products SET rating = ?, rating_count = ? WHERE id = ?', [avg, stats.count, productId]);
    }

    return res.json({ success: true, reviewId: revId });
  });

  const handleCreateProduct = (req: AuthenticatedRequest, res: Response) => {
    const {
      name,
      category_id,
      categoryName,
      description = '',
      price = 0,
      discount_percent = 0,
      stock_quantity,
      stockQuantity,
      low_stock_threshold = 10,
      warehouse_rack_location,
      rackLocation,
      weight_grams,
      weightGrams,
      image_url,
      imageUrl
    } = req.body;

    if (!name || price === undefined) {
      return res.status(400).json({ error: 'Product name and price are required' });
    }

    const id = `prod-${Date.now()}`;
    const rack = warehouse_rack_location || rackLocation || 'Rack A-01';
    const weight = weight_grams || weightGrams || 500;
    const img = image_url || imageUrl || 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=500&q=80';
    const stock = stock_quantity ?? stockQuantity ?? 50;

    let catId = category_id;
    if (!catId && categoryName) {
      const existingCat = queryOne<{ id: string }>(
        'SELECT id FROM categories WHERE name = ? OR slug = ?',
        [categoryName, categoryName.toLowerCase().replace(/\s+/g, '-')]
      );
      if (existingCat) {
        catId = existingCat.id;
      } else {
        catId = `cat-${Date.now()}`;
        run('INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)', [
          catId,
          categoryName,
          categoryName.toLowerCase().replace(/\s+/g, '-')
        ]);
      }
    }
    if (!catId) catId = 'cat-electronics';

    transaction(() => {
      run(
        `INSERT INTO products (id, name, category_id, description, price, discount_percent, image_url, warehouse_rack_location, weight_grams)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, name, catId, description, Number(price), Number(discount_percent), img, rack, Number(weight)]
      );

      run('INSERT INTO inventory (product_id, stock_quantity, low_stock_threshold) VALUES (?, ?, ?)', [
        id,
        Number(stock),
        Number(low_stock_threshold)
      ]);
    });

    return res.json({ id, success: true });
  };

  const handleUpdateProduct = (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const {
      name,
      category_id,
      categoryName,
      description = '',
      price = 0,
      discount_percent = 0,
      stock_quantity,
      stockQuantity,
      low_stock_threshold = 10,
      warehouse_rack_location,
      rackLocation,
      weight_grams,
      weightGrams,
      image_url,
      imageUrl
    } = req.body;

    const rack = warehouse_rack_location || rackLocation || 'Rack A-01';
    const weight = weight_grams || weightGrams || 500;
    const img = image_url || imageUrl || 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=500&q=80';
    const stock = stock_quantity ?? stockQuantity;

    let catId = category_id;
    if (!catId && categoryName) {
      const existingCat = queryOne<{ id: string }>(
        'SELECT id FROM categories WHERE name = ? OR slug = ?',
        [categoryName, categoryName.toLowerCase().replace(/\s+/g, '-')]
      );
      if (existingCat) {
        catId = existingCat.id;
      }
    }

    transaction(() => {
      if (catId) {
        run(
          `UPDATE products SET name = ?, category_id = ?, description = ?, price = ?, discount_percent = ?, warehouse_rack_location = ?, weight_grams = ?, image_url = ? WHERE id = ?`,
          [name, catId, description, Number(price), Number(discount_percent), rack, Number(weight), img, id]
        );
      } else {
        run(
          `UPDATE products SET name = ?, description = ?, price = ?, discount_percent = ?, warehouse_rack_location = ?, weight_grams = ?, image_url = ? WHERE id = ?`,
          [name, description, Number(price), Number(discount_percent), rack, Number(weight), img, id]
        );
      }

      if (stock !== undefined) {
        run('UPDATE inventory SET stock_quantity = ?, low_stock_threshold = ? WHERE product_id = ?', [
          Number(stock),
          Number(low_stock_threshold),
          id
        ]);
      }
    });

    return res.json({ success: true });
  };

  const handleDeleteProduct = (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    transaction(() => {
      run('DELETE FROM inventory WHERE product_id = ?', [id]);
      run('DELETE FROM products WHERE id = ?', [id]);
    });
    return res.json({ success: true });
  };

  router.post(['/catalog/products', '/inventory/products', '/products'], requireStaff, handleCreateProduct);
  router.put(['/catalog/products/:id', '/inventory/products/:id', '/products/:id'], requireStaff, handleUpdateProduct);
  router.delete(['/catalog/products/:id', '/inventory/products/:id', '/products/:id'], requireStaff, handleDeleteProduct);

  // ==========================================
  // CART
  // ==========================================
  router.get(['/cart', '/cart/items'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;

    const items = query(
      `
      SELECT c.id as cart_item_id, c.id, c.quantity, p.*, inv.stock_quantity
      FROM cart_items c
      JOIN products p ON c.product_id = p.id
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE c.customer_id = ?
    `,
      [userId]
    );

    let subtotal = 0;
    for (const item of items) {
      subtotal += item.price * item.quantity;
    }
    const gst = Math.round(subtotal * 0.18 * 100) / 100;
    const total = subtotal + gst;

    return res.json({ items, subtotal, gst, total });
  });

  router.post(['/cart', '/cart/items'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const { productId, quantity = 1 } = req.body;

    if (!productId || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'Valid product ID and positive quantity are required' });
    }

    const prod = queryOne('SELECT id FROM products WHERE id = ?', [productId]);
    if (!prod) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const existing = queryOne<{ id: string; quantity: number }>(
      'SELECT id, quantity FROM cart_items WHERE customer_id = ? AND product_id = ?',
      [userId, productId]
    );

    if (existing) {
      run('UPDATE cart_items SET quantity = quantity + ? WHERE id = ?', [Number(quantity), existing.id]);
    } else {
      const id = `cart-${Date.now()}`;
      run('INSERT INTO cart_items (id, customer_id, product_id, quantity) VALUES (?, ?, ?, ?)', [
        id,
        userId,
        productId,
        Number(quantity)
      ]);
    }

    return res.json({ success: true });
  });

  router.patch(['/cart/:id', '/cart/items/:id'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { quantity } = req.body;
    const userId = req.user!.id;

    if (Number(quantity) <= 0) {
      run('DELETE FROM cart_items WHERE id = ? AND customer_id = ?', [id, userId]);
    } else {
      run('UPDATE cart_items SET quantity = ? WHERE id = ? AND customer_id = ?', [Number(quantity), id, userId]);
    }
    return res.json({ success: true });
  });

  router.delete(['/cart/:id', '/cart/items/:id'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userId = req.user!.id;
    run('DELETE FROM cart_items WHERE id = ? AND customer_id = ?', [id, userId]);
    return res.json({ success: true });
  });

  router.delete('/cart', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    run('DELETE FROM cart_items WHERE customer_id = ?', [userId]);
    return res.json({ success: true });
  });

  // ==========================================
  // WISHLIST
  // ==========================================
  router.get('/wishlist', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const items = query(
      `
      SELECT w.id as wishlist_id, p.*, inv.stock_quantity
      FROM wishlist_items w
      JOIN products p ON w.product_id = p.id
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE w.customer_id = ?
    `,
      [userId]
    );
    return res.json(items);
  });

  router.post('/wishlist/toggle', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const { productId } = req.body;

    if (!productId) {
      return res.status(400).json({ error: 'Product ID required' });
    }

    const existing = queryOne<{ id: string }>(
      'SELECT id FROM wishlist_items WHERE customer_id = ? AND product_id = ?',
      [userId, productId]
    );

    if (existing) {
      run('DELETE FROM wishlist_items WHERE id = ?', [existing.id]);
      return res.json({ inWishlist: false });
    } else {
      run('INSERT INTO wishlist_items (id, customer_id, product_id) VALUES (?, ?, ?)', [
        `wsh-${Date.now()}`,
        userId,
        productId
      ]);
      return res.json({ inWishlist: true });
    }
  });

  // ==========================================
  // ADDRESSES
  // ==========================================
  router.get(['/addresses', '/auth/addresses'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const addresses = query('SELECT * FROM addresses WHERE customer_id = ? ORDER BY is_default DESC', [userId]);
    return res.json(addresses);
  });

  router.post(['/addresses', '/auth/addresses'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const {
      label,
      full_name,
      fullName,
      phone,
      line1,
      line2,
      city,
      state,
      pincode,
      is_default,
      isDefault
    } = req.body;

    if (!line1 || !city || !pincode) {
      return res.status(400).json({ error: 'Address line, city, and pincode are required' });
    }

    const resolvedName = full_name ?? fullName ?? '';
    const resolvedDefault = (is_default ?? isDefault) ? 1 : 0;
    const id = `addr-${Date.now()}`;
    if (resolvedDefault) {
      run('UPDATE addresses SET is_default = 0 WHERE customer_id = ?', [userId]);
    }

    run(
      `INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, is_default)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, label || 'Home', resolvedName, phone || '', line1, line2 || '', city, state || '', pincode, resolvedDefault]
    );

    const created = queryOne('SELECT * FROM addresses WHERE id = ?', [id]);
    return res.json({ ...(created || {}), id, success: true });
  });

  router.put(['/addresses/:id', '/auth/addresses/:id'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { label, full_name, phone, line1, line2, city, state, pincode, is_default } = req.body;
    const userId = req.user!.id;

    if (is_default) {
      run('UPDATE addresses SET is_default = 0 WHERE customer_id = ?', [userId]);
    }

    run(
      `UPDATE addresses SET label = ?, full_name = ?, phone = ?, line1 = ?, line2 = ?, city = ?, state = ?, pincode = ?, is_default = ?
      WHERE id = ? AND customer_id = ?`,
      [label, full_name, phone, line1, line2 || '', city, state, pincode, is_default ? 1 : 0, id, userId]
    );

    return res.json({ success: true });
  });

  router.delete(['/addresses/:id', '/auth/addresses/:id'], requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userId = req.user!.id;
    run('DELETE FROM addresses WHERE id = ? AND customer_id = ?', [id, userId]);
    return res.json({ success: true });
  });

  // ==========================================
  // ORDERS & CHECKOUT
  // ==========================================
  const getOrdersHandler = (req: Request, res: Response) => {
    const user = optionalUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const { status, city, customerId } = req.query;

    let sql = `
      SELECT o.*, u.name as customer_name, u.email as customer_email,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) as item_count,
        (SELECT p.name FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_item_name,
        (SELECT p.image_url FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_item_image
      FROM orders o
      JOIN users u ON o.customer_id = u.id
      WHERE 1=1
    `;
    const params: any[] = [];

    // Customer can only view their own orders
    if (user.role === 'customer') {
      sql += ` AND o.customer_id = ?`;
      params.push(user.id);
    } else if (customerId) {
      sql += ` AND o.customer_id = ?`;
      params.push(customerId);
    }

    if (status && status !== 'ALL') {
      sql += ` AND o.status = ?`;
      params.push(status);
    }

    if (city && city !== 'ALL') {
      sql += ` AND o.destination_city = ?`;
      params.push(city);
    }

    sql += ` ORDER BY o.created_at DESC`;
    const orders = query(sql, params);
    return res.json(orders);
  };

  router.get('/orders', getOrdersHandler);
  router.get('/customer/orders', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user!.id;
    const orders = query(
      `
      SELECT o.*, u.name as customer_name, u.email as customer_email,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) as item_count,
        (SELECT p.name FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_item_name,
        (SELECT p.image_url FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_item_image
      FROM orders o
      JOIN users u ON o.customer_id = u.id
      WHERE o.customer_id = ?
      ORDER BY o.created_at DESC
    `,
      [userId]
    );
    return res.json(orders);
  });

  router.get('/orders/:id', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const user = req.user!;

    const order = queryOne(
      `
      SELECT o.*, u.name as customer_name, u.email as customer_email, u.phone as customer_phone,
             a.line1, a.line2, a.city, a.state, a.pincode, a.full_name as recipient_name, a.phone as recipient_phone,
             inv.id as invoice_id
      FROM orders o
      JOIN users u ON o.customer_id = u.id
      LEFT JOIN addresses a ON o.address_id = a.id
      LEFT JOIN invoices inv ON o.id = inv.order_id
      WHERE o.id = ?
    `,
      [id]
    );

    if (!order) return res.status(404).json({ error: 'Order not found' });

    // Customer can only view own order
    if (user.role === 'customer' && order.customer_id !== user.id) {
      return res.status(403).json({ error: 'Access denied to this order' });
    }

    const items = query(
      `
      SELECT oi.*, p.name, p.image_url, p.warehouse_rack_location, p.weight_grams
      FROM order_items oi
      JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `,
      [id]
    );

    const history = query('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY changed_at ASC', [id]);
    const picking = queryOne('SELECT * FROM picking_tasks WHERE order_id = ?', [id]);
    const packing = queryOne('SELECT * FROM packing_tasks WHERE order_id = ?', [id]);
    const sorting = queryOne('SELECT * FROM sorting_logs WHERE order_id = ?', [id]);
    const hardware = ensureOrderHardwareRecord(id);

    return res.json({ order, items, history, picking, packing, sorting, hardware });
  });

  // REAL ORDER CREATION & CHECKOUT
  const handleCheckout = (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const { addressId, paymentMethod, directItem } = req.body;

    let itemsToProcess: { productId: string; quantity: number }[] = [];

    if (directItem) {
      if (!directItem.productId || !directItem.quantity || Number(directItem.quantity) <= 0) {
        return res.status(400).json({ error: 'Invalid product or quantity for direct checkout' });
      }
      itemsToProcess = [{ productId: directItem.productId, quantity: Number(directItem.quantity) }];
    } else {
      const cartRows = query<{ product_id: string; quantity: number }>(
        'SELECT product_id, quantity FROM cart_items WHERE customer_id = ?',
        [user.id]
      );

      if (!cartRows || cartRows.length === 0) {
        return res.status(400).json({ error: 'Cart is empty' });
      }
      itemsToProcess = cartRows.map(r => ({ productId: r.product_id, quantity: r.quantity }));
    }

    // 1. Validate all products and check inventory availability
    const validatedItems: { product: any; quantity: number; unitPrice: number }[] = [];
    for (const item of itemsToProcess) {
      const product = queryOne<{ id: string; name: string; price: number }>(
        'SELECT id, name, price FROM products WHERE id = ?',
        [item.productId]
      );

      if (!product) {
        return res.status(400).json({ error: `Product not found: ${item.productId}` });
      }

      const inv = queryOne<{ stock_quantity: number; low_stock_threshold: number }>(
        'SELECT stock_quantity, low_stock_threshold FROM inventory WHERE product_id = ?',
        [item.productId]
      );

      const availableStock = inv ? inv.stock_quantity : 0;
      if (availableStock < item.quantity) {
        return res.status(409).json({
          error: `Insufficient stock for "${product.name}". Requested: ${item.quantity}, Available: ${availableStock}.`
        });
      }

      validatedItems.push({
        product,
        quantity: item.quantity,
        unitPrice: product.price
      });
    }

    // 2. Lookup destination city from address
    let destinationCity = 'Pune';
    if (addressId) {
      const address = queryOne<{ city: string }>('SELECT city FROM addresses WHERE id = ?', [addressId]);
      if (address && address.city) {
        destinationCity = address.city;
      }
    }

    // 3. Backend determines final price & GST (never trust client)
    let subtotal = 0;
    for (const item of validatedItems) {
      subtotal += item.unitPrice * item.quantity;
    }
    const gst = Math.round(subtotal * 0.18 * 100) / 100;
    const total = subtotal + gst;

    // 4. Generate Unique IDs
    const orderRows = query<{ id: string }>('SELECT id FROM orders');
    let maxNum = 10400;
    for (const row of orderRows) {
      const match = row.id ? row.id.match(/ORD-(\d+)/) : null;
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
    const orderNumber = maxNum + 1;
    const orderId = `ORD-${orderNumber}`;
    const invoiceId = `INV-2026-${orderNumber}`;
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    const lowStockAlerts: { productId: string; productName: string; remaining: number }[] = [];

    const destinations = query<{ city: string; bin_label: string }>('SELECT city, bin_label FROM destinations');
    const assignedBin = resolveDestinationBin(destinationCity, destinations);
    const primaryItemName = validatedItems[0]?.product?.name || '12V 1A SMPS';
    const qrCodeData = buildOrderQrPayload({
      orderId,
      itemName: primaryItemName,
      destinationCity,
      binLabel: assignedBin
    });

    // 5. Execute transaction: Atomic creation and inventory decrement
    try {
      transaction(() => {
        run(
          `INSERT INTO orders (id, customer_id, address_id, destination_city, status, payment_status, payment_method, subtotal, gst_amount, total_amount, assigned_bin, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'CONFIRMED', 'PAID', ?, ?, ?, ?, ?, ?, ?)`,
          [orderId, user.id, addressId || null, destinationCity, paymentMethod || 'UPI', subtotal, gst, total, assignedBin, now, now]
        );

        for (const item of validatedItems) {
          const oiId = `oi-${orderId}-${item.product.id}-${Date.now()}`;
          run(
            `INSERT INTO order_items (id, order_id, product_id, quantity, unit_price) VALUES (?, ?, ?, ?, ?)`,
            [oiId, orderId, item.product.id, item.quantity, item.unitPrice]
          );

          // Atomic inventory decrement preventing negative stock
          run(
            'UPDATE inventory SET stock_quantity = MAX(0, stock_quantity - ?) WHERE product_id = ?',
            [item.quantity, item.product.id]
          );

          // Check if low stock threshold reached
          const postInv = queryOne<{ stock_quantity: number; low_stock_threshold: number }>(
            'SELECT stock_quantity, low_stock_threshold FROM inventory WHERE product_id = ?',
            [item.product.id]
          );

          if (postInv && postInv.stock_quantity <= postInv.low_stock_threshold) {
            lowStockAlerts.push({
              productId: item.product.id,
              productName: item.product.name,
              remaining: postInv.stock_quantity
            });
            const altId = `alt-ls-${Date.now()}-${item.product.id}`;
            run(
              `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
              VALUES (?, 'LOW_STOCK', 'warning', ?, 0, ?)`,
              [altId, `Low stock alert for "${item.product.name}": only ${postInv.stock_quantity} remaining.`, now]
            );
          }
        }

        // Status histories
        run(
          "INSERT INTO order_status_history (id, order_id, status, note, changed_at) VALUES (?, ?, 'PLACED', 'Order placed via Customer Storefront', ?)",
          [`hist-${orderId}-1`, orderId, now]
        );
        run(
          "INSERT INTO order_status_history (id, order_id, status, note, changed_at) VALUES (?, ?, 'CONFIRMED', 'Payment verified successfully — QR generated for Operator Picking', ?)",
          [`hist-${orderId}-2`, orderId, now]
        );

        // Picking task
        run("INSERT INTO picking_tasks (id, order_id, status) VALUES (?, ?, 'PENDING')", [`pick-${orderId}`, orderId]);

        // Pre-generate QR code & hardware checklist state for Operator Picking Screen
        run(
          "INSERT INTO order_hardware_state (order_id, qr_code_data, updated_at) VALUES (?, ?, ?)",
          [orderId, qrCodeData, now]
        );

        // Invoice record
        run("INSERT INTO invoices (id, order_id, gstin, issued_at) VALUES (?, ?, '27AABCP1234F1Z9', ?)", [
          invoiceId,
          orderId,
          now
        ]);

        // Clear cart if not direct checkout
        if (!directItem) {
          run('DELETE FROM cart_items WHERE customer_id = ?', [user.id]);
        }
      });
    } catch (dbErr: any) {
      console.error('Order creation transaction failed:', dbErr);
      return res.status(500).json({ error: 'Order creation failed. Please try again.' });
    }

    // 6. Emit real-time updates via Socket.io (both event naming conventions)
    const statusPayload = {
      orderId,
      oldStatus: 'PLACED',
      newStatus: 'CONFIRMED',
      status: 'CONFIRMED',
      destinationCity,
      assignedBin,
      qrCodeData,
      primaryItemName,
      timestamp: now
    };
    io.emit('order:created', statusPayload);
    io.emit('order:status_changed', statusPayload);
    io.emit('order:status:changed', statusPayload);

    for (const alert of lowStockAlerts) {
      io.emit('inventory:low_stock', {
        productId: alert.productId,
        productName: alert.productName,
        stockQuantity: alert.remaining
      });
    }

    return res.json({
      success: true,
      id: orderId,
      orderId,
      invoiceId,
      destinationCity,
      assignedBin,
      qrCodeData,
      subtotal,
      gst,
      total
    });
  };

  router.post(['/orders/checkout', '/orders'], requireUser, handleCheckout);

  // Controlled status transition endpoint
  const handleStatusPatch = (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { status, note } = req.body;
    const user = req.user!;

    if (!status) {
      return res.status(400).json({ error: 'Target status is required' });
    }

    const isAdmin = user.role === 'admin';
    const result = transitionOrderStatus(id, status, note || `Status updated by ${user.role} ${user.name}`, io, isAdmin);

    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }

    return res.json({ success: true, newStatus: status, oldStatus: result.oldStatus });
  };

  router.patch('/orders/:id/status', requireStaff, handleStatusPatch);
  router.post('/orders/:id/status', requireStaff, handleStatusPatch);

  router.post('/orders/:id/cancel', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const user = req.user!;
    const order = queryOne<{ status: string; customer_id: string }>('SELECT status, customer_id FROM orders WHERE id = ?', [id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (user.role === 'customer' && order.customer_id !== user.id) {
      return res.status(403).json({ error: 'Cannot cancel order belonging to another customer' });
    }

    if (['PACKED', 'ON_CONVEYOR', 'SORTED', 'DISPATCHED', 'DELIVERED'].includes(order.status) && user.role !== 'admin') {
      return res.status(400).json({ error: 'Order has already been packed/dispatched and cannot be cancelled' });
    }

    const result = transitionOrderStatus(id, 'CANCELLED', `Order cancelled by ${user.role} ${user.name}`, io, user.role === 'admin');
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }

    return res.json({ success: true });
  });

  router.post('/orders/:id/return', requireUser, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { reason } = req.body;
    const user = req.user!;
    const order = queryOne<{ status: string; customer_id: string }>('SELECT status, customer_id FROM orders WHERE id = ?', [id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (user.role === 'customer' && order.customer_id !== user.id) {
      return res.status(403).json({ error: 'Cannot return order belonging to another customer' });
    }

    if (order.status !== 'DELIVERED') {
      return res.status(400).json({ error: 'Only delivered orders can be returned' });
    }

    const result = transitionOrderStatus(id, 'RETURN_REQUESTED', `Return requested: ${reason || 'Customer initiated'}`, io);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }

    return res.json({ success: true });
  });

  // ==========================================
  // INVOICES
  // ==========================================
  router.get(['/invoices', '/billing/invoices'], (req: Request, res: Response) => {
    const user = optionalUser(req);
    let sql = `
      SELECT inv.*, o.id as order_id, o.total_amount, o.gst_amount, o.subtotal, o.payment_status, o.payment_method, o.created_at as order_date,
             u.name as customer_name, u.email as customer_email, o.destination_city
      FROM invoices inv
      JOIN orders o ON inv.order_id = o.id
      JOIN users u ON o.customer_id = u.id
    `;
    const params: any[] = [];
    if (user && user.role === 'customer') {
      sql += ` WHERE o.customer_id = ?`;
      params.push(user.id);
    }
    sql += ` ORDER BY inv.issued_at DESC`;
    const invoices = query(sql, params);
    return res.json(invoices);
  });

  router.get(['/invoices/:orderId', '/billing/invoices/:orderId', '/billing/invoices/order/:orderId'], (req: Request, res: Response) => {
    const { orderId } = req.params;
    const user = optionalUser(req);

    const invoice = queryOne(
      `
      SELECT inv.*, o.id as order_id, o.total_amount, o.gst_amount, o.subtotal, o.payment_status, o.payment_method, o.created_at as order_date,
             o.customer_id, u.name as customer_name, u.email as customer_email, u.phone as customer_phone,
             a.line1, a.line2, a.city, a.state, a.pincode
      FROM invoices inv
      JOIN orders o ON inv.order_id = o.id
      JOIN users u ON o.customer_id = u.id
      LEFT JOIN addresses a ON o.address_id = a.id
      WHERE o.id = ? OR inv.id = ?
    `,
      [orderId, orderId]
    );

    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    if (user && user.role === 'customer' && invoice.customer_id !== user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const items = query(
      `
      SELECT oi.*, p.name as product_name
      FROM order_items oi
      JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `,
      [invoice.order_id]
    );

    return res.json({ invoice, items });
  });

  // ==========================================
  // WAREHOUSE / OPERATOR
  // ==========================================
  const getWarehouseQueue = (_req: Request, res: Response) => {
    const orders = query(`
      SELECT o.*, u.name as customer_name,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) as item_count,
        (SELECT p.name FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_product_name,
        (SELECT p.warehouse_rack_location FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as primary_rack_location,
        pt.status as picking_status,
        pkt.status as packing_status,
        ohs.qr_code_data,
        ohs.ir1_detected,
        ohs.ir1_at,
        ohs.camera_scanned,
        ohs.qr_verified,
        ohs.scanned_qr_text,
        ohs.camera_at,
        ohs.ir3_detected,
        ohs.ir3_at,
        ohs.robo_sorted,
        ohs.robo_at,
        ohs.is_trashed
      FROM orders o
      JOIN users u ON o.customer_id = u.id
      LEFT JOIN picking_tasks pt ON o.id = pt.order_id
      LEFT JOIN packing_tasks pkt ON o.id = pkt.order_id
      LEFT JOIN order_hardware_state ohs ON o.id = ohs.order_id
      WHERE o.status NOT IN ('CANCELLED')
      ORDER BY o.created_at DESC
    `);

    const activeOrderIds = orders
      .filter(o => o.status !== 'DISPATCHED' && o.status !== 'DELIVERED')
      .map(o => o.id);

    const itemsByOrderId = new Map<string, any[]>();
    if (activeOrderIds.length > 0) {
      const placeholders = activeOrderIds.map(() => '?').join(',');
      const allItems = query(
        `
        SELECT oi.*, p.name, p.image_url, p.warehouse_rack_location, p.weight_grams
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id IN (${placeholders})
      `,
        activeOrderIds
      );
      for (const item of allItems) {
        const list = itemsByOrderId.get(item.order_id) || [];
        list.push(item);
        itemsByOrderId.set(item.order_id, list);
      }
    }

    const enrichedOrders = orders.map(o => ({
      ...o,
      items: itemsByOrderId.get(o.id) || [],
      hardware: o.qr_code_data || o.ir1_detected || o.camera_scanned || o.ir3_detected || o.robo_sorted
        ? {
            order_id: o.id,
            qr_code_data: o.qr_code_data || null,
            ir1_detected: o.ir1_detected || 0,
            ir1_at: o.ir1_at || null,
            camera_scanned: o.camera_scanned || 0,
            qr_verified: o.qr_verified || 0,
            scanned_qr_text: o.scanned_qr_text || null,
            camera_at: o.camera_at || null,
            ir3_detected: o.ir3_detected || 0,
            ir3_at: o.ir3_at || null,
            robo_sorted: o.robo_sorted || 0,
            robo_at: o.robo_at || null,
            is_trashed: o.is_trashed || 0
          }
        : null
    }));

    const queue = {
      newOrders: enrichedOrders.filter(o => o.status === 'CONFIRMED'),
      picking: enrichedOrders.filter(o => o.status === 'PICKING'),
      packing: enrichedOrders.filter(o => o.status === 'PICKED' || o.status === 'PACKING'),
      ready: enrichedOrders.filter(o => o.status === 'PACKED'),
      conveyor: enrichedOrders.filter(o => ['ON_CONVEYOR', 'CONVEYOR_QUEUED', 'DETECTED', 'SORTING', 'SORTED'].includes(o.status)),
      dispatched: enrichedOrders.filter(o => o.status === 'DISPATCHED' || o.status === 'DELIVERED')
    };

    return res.json(queue);
  };

  router.get('/warehouse/queue', requireStaff, getWarehouseQueue);
  router.get(['/warehouse/orders', '/warehouse/jobs'], requireStaff, getWarehouseQueue);

  router.post(['/warehouse/picking/start/:orderId', '/warehouse/orders/:orderId/start-picking'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const { orderId } = req.params;
    const user = req.user!;

    run('UPDATE picking_tasks SET status = "PICKING", assigned_operator_id = ? WHERE order_id = ?', [user.id, orderId]);
    const transition = transitionOrderStatus(orderId, 'PICKING', `Operator ${user.name} began picking items from warehouse racks`, io);
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/picking/complete/:orderId', '/warehouse/orders/:orderId/picked'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const { orderId } = req.params;
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    run('UPDATE picking_tasks SET status = "PICKED", picked_at = ? WHERE order_id = ?', [now, orderId]);

    const existingPacking = queryOne('SELECT id FROM packing_tasks WHERE order_id = ?', [orderId]);
    if (!existingPacking) {
      run("INSERT INTO packing_tasks (id, order_id, status) VALUES (?, ?, 'PENDING')", [`pack-${orderId}`, orderId]);
    }

    const transition = transitionOrderStatus(orderId, 'PICKED', 'All items retrieved from racks, sent to packing table', io);
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/packing/complete/:orderId', '/warehouse/orders/:orderId/packed'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const { orderId } = req.params;
    const weight_grams = req.body.weightGrams ?? req.body.weight_grams ?? 450;
    const dimensions = req.body.dimensions || '22x16x8 cm';
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    run(
      'UPDATE packing_tasks SET status = "PACKED", weight_grams = ?, dimensions = ?, packed_at = ? WHERE order_id = ?',
      [weight_grams, dimensions, now, orderId]
    );

    const transition = transitionOrderStatus(
      orderId,
      'PACKED',
      `Carton verified & sealed (${weight_grams}g, ${dimensions}). Shipping label applied.`,
      io
    );
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/conveyor/send/:orderId', '/warehouse/conveyor/infeed'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const orderId = req.params.orderId || req.body.orderId;
    if (!orderId) return res.status(400).json({ error: 'Order ID required' });

    const transition = transitionOrderStatus(orderId, 'ON_CONVEYOR', 'Order loaded onto automated infeed conveyor belt', io);
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/orders/:orderId/dispatch', '/warehouse/dispatch/:orderId'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const { orderId } = req.params;
    const transition = transitionOrderStatus(orderId, 'DISPATCHED', 'Order handed over to delivery carrier logistics', io);
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/orders/:orderId/deliver', '/warehouse/deliver/:orderId'], requireStaff, (req: AuthenticatedRequest, res: Response) => {
    const { orderId } = req.params;
    const transition = transitionOrderStatus(orderId, 'DELIVERED', 'Order successfully delivered to customer destination', io);
    if (!transition.success) {
      return res.status(400).json({ error: transition.error });
    }
    return res.json({ success: true });
  });

  router.post('/warehouse/conveyor/control', requireStaff, (req: Request, res: Response) => {
    const action = String(req.body.action || '').toLowerCase();
    if (action === 'start') startConveyor();
    else if (action === 'stop') stopConveyor();
    else if (action === 'pause') pauseConveyor();
    else if (action === 'emergency_stop') emergencyStop();

    const state = getMachineState();
    return res.json({ ...state, success: true, machineState: state });
  });

  router.post(['/warehouse/debug/fault', '/warehouse/conveyor/simulate-fault'], requireStaff, (req: Request, res: Response) => {
    const target = req.body.target || req.body.faultType;
    simulateFault(target);
    const state = getMachineState();
    return res.json({ ...state, success: true, machineState: state });
  });

  // ==========================================
  // ESP32 & HARDWARE PIPELINE ENDPOINTS
  // ==========================================
  router.get('/hardware/state', requireStaffOrDevice, (_req: Request, res: Response) => {
    const state = getMachineState();
    const activeHw = state.activeOrderId ? ensureOrderHardwareRecord(state.activeOrderId) : null;
    return res.json({
      ...state,
      activeOrderHardware: activeHw,
      trashCount: getTrashCount()
    });
  });

  router.post('/hardware/heartbeat', requireStaffOrDevice, (req: Request, res: Response) => {
    const { rssi, ip, firmwareVersion } = req.body || {};
    machineState.esp32 = 'ONLINE';
    machineState.wifi = 'CONNECTED';
    io.emit('machine:status', getMachineState());
    return res.json({
      ok: true,
      serverTime: new Date().toISOString(),
      rssi: rssi ?? null,
      ip: ip ?? null,
      firmwareVersion: firmwareVersion ?? null,
      pendingCommand: machineState.pendingCommand,
      conveyor: machineState.conveyor
    });
  });

  router.get('/hardware/orders/active', requireStaffOrDevice, (_req: Request, res: Response) => {
    const orders = query(`
      SELECT o.id, o.destination_city, o.status, o.assigned_bin, o.created_at,
             (SELECT p.name FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = o.id LIMIT 1) as item_name
      FROM orders o
      WHERE o.status IN ('CONFIRMED', 'PICKING', 'PICKED', 'PACKED', 'ON_CONVEYOR', 'DETECTED', 'SORTING')
      ORDER BY o.created_at DESC
      LIMIT 20
    `);
    const destinations = query<{ city: string; bin_label: string }>('SELECT city, bin_label FROM destinations');
    const enriched = orders.map((o: any) => {
      const hw = ensureOrderHardwareRecord(o.id);
      const binLabel = o.assigned_bin || resolveDestinationBin(o.destination_city, destinations);
      const servoAngle = getServoAngleForBin(binLabel, destinations);
      return {
        ...o,
        assigned_bin: binLabel,
        servo_angle: servoAngle,
        qr_code_data: hw?.qr_code_data || buildOrderQrPayload({
          orderId: o.id,
          itemName: o.item_name || '12V 1A SMPS',
          destinationCity: o.destination_city,
          binLabel
        }),
        hardware: hw
      };
    });
    return res.json({ orders: enriched, trashCount: getTrashCount() });
  });

  router.post('/hardware/ir1', requireStaffOrDevice, (req: Request, res: Response) => {
    const { orderId, detected = true } = req.body || {};
    if (!detected) {
      machineState.ir1Sensor = 'IDLE';
      machineState.sensor = 'IDLE';
      io.emit('machine:status', getMachineState());
      return res.json({ success: true, detected: false, machineState: getMachineState() });
    }
    const result = triggerIr1Sensor(orderId);
    if (!result.success) {
      return res.status(404).json(result);
    }
    return res.json(result);
  });

  router.post('/hardware/camera/scan', requireStaffOrDevice, (req: Request, res: Response) => {
    const { qrData, orderId } = req.body || {};
    const result = processCameraQrScan(qrData, orderId);
    if (!result.success) {
      return res.status(400).json(result);
    }
    return res.json(result);
  });

  router.post('/hardware/ir3', requireStaffOrDevice, async (req: Request, res: Response) => {
    const { orderId, detected = true, autoSort = true } = req.body || {};
    if (!detected) {
      machineState.ir3Sensor = 'IDLE';
      machineState.sensor = 'IDLE';
      io.emit('machine:status', getMachineState());
      return res.json({ success: true, detected: false, machineState: getMachineState() });
    }
    const result = await triggerIr3Sensor(orderId, autoSort !== false);
    if (!result.success) {
      return res.status(400).json(result);
    }
    return res.json(result);
  });

  router.post('/hardware/robot/sort', requireStaffOrDevice, async (req: Request, res: Response) => {
    const { orderId, bin, result = 'SUCCESS' } = req.body || {};
    const sortRes = await executeRobotSort(orderId, bin, result, 150);
    if (!sortRes.success) {
      return res.status(400).json(sortRes);
    }
    return res.json(sortRes);
  });

  router.get('/hardware/trash', requireStaffOrDevice, (_req: Request, res: Response) => {
    const logs = query('SELECT * FROM trash_logs ORDER BY detected_at DESC LIMIT 50');
    return res.json({ trashCount: getTrashCount(), logs });
  });

  router.get(['/warehouse/bins', '/warehouse/destinations', '/admin/destinations'], (_req: Request, res: Response) => {
    const destinations = query('SELECT * FROM destinations ORDER BY city ASC');
    const today = new Date().toISOString().substring(0, 10);

    const counts = query<{ assigned_bin: string; count: number }>(
      `
      SELECT assigned_bin, COUNT(*) as count
      FROM sorting_logs
      WHERE detected_at >= ?
      GROUP BY assigned_bin
    `,
      [`${today} 00:00:00`]
    );

    const countMap: Record<string, number> = {};
    for (const c of counts) {
      if (c.assigned_bin) countMap[c.assigned_bin] = c.count;
    }

    const bins = destinations.map((d: any, idx: number) => ({
      ...d,
      servo_deflection_angle: d.servo_deflection_angle ?? (30 + idx * 25),
      pin_mapping: d.pin_mapping ?? (idx + 1),
      countToday: countMap[d.bin_label] || 0
    }));

    return res.json(bins);
  });

  router.put(['/warehouse/destinations/:id', '/admin/destinations/:id'], requireStaff, (req: Request, res: Response) => {
    const { id } = req.params;
    const { city, bin_label } = req.body;
    if (bin_label) {
      run('UPDATE destinations SET city = ?, bin_label = ? WHERE id = ?', [city, bin_label, id]);
    } else {
      run('UPDATE destinations SET city = ? WHERE id = ?', [city, id]);
    }
    return res.json({ success: true });
  });

  router.post(['/warehouse/destinations', '/admin/destinations'], requireStaff, (req: Request, res: Response) => {
    const { city, bin_label = 'BIN-1' } = req.body;
    const id = `dest-${Date.now()}`;
    run('INSERT INTO destinations (id, city, bin_label) VALUES (?, ?, ?)', [id, city, bin_label]);
    return res.json({ id, success: true });
  });

  router.get('/warehouse/sorting-logs', requireStaff, (_req: Request, res: Response) => {
    const logs = query(`
      SELECT sl.*, o.destination_city
      FROM sorting_logs sl
      JOIN orders o ON sl.order_id = o.id
      ORDER BY sl.detected_at DESC
      LIMIT 50
    `);
    return res.json(logs);
  });

  router.get(['/warehouse/machine-state', '/warehouse/conveyor/state'], (_req: Request, res: Response) => {
    return res.json(getMachineState());
  });

  // ==========================================
  // INVENTORY
  // ==========================================
  const getInventoryHandler = (_req: Request, res: Response) => {
    const items = query(`
      SELECT p.id, inv.product_id, inv.stock_quantity, inv.low_stock_threshold,
             p.name, p.price, p.category_id, p.warehouse_rack_location, p.weight_grams, p.image_url, p.description, p.rating, p.rating_count,
             c.name as category_name
      FROM inventory inv
      JOIN products p ON inv.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      ORDER BY p.name ASC
    `);
    return res.json(items);
  };

  router.get('/inventory', getInventoryHandler);
  router.get('/inventory/products', getInventoryHandler);
  router.get('/admin/inventory', requireStaff, getInventoryHandler);

  router.post(['/inventory/adjust', '/inventory/adjust/:productId'], requireStaff, (req: Request, res: Response) => {
    const productId = req.params.productId || req.body.productId;
    const { delta, newStockQuantity, reason } = req.body;

    if (!productId) {
      return res.status(400).json({ error: 'Product ID is required' });
    }

    if (newStockQuantity !== undefined) {
      run('UPDATE inventory SET stock_quantity = MAX(0, ?) WHERE product_id = ?', [Number(newStockQuantity), productId]);
    } else if (delta !== undefined) {
      run('UPDATE inventory SET stock_quantity = MAX(0, stock_quantity + ?) WHERE product_id = ?', [Number(delta), productId]);
    }

    const inv = queryOne<{ stock_quantity: number; low_stock_threshold: number; name: string }>(
      `
      SELECT inv.stock_quantity, inv.low_stock_threshold, p.name
      FROM inventory inv JOIN products p ON inv.product_id = p.id WHERE inv.product_id = ?
    `,
      [productId]
    );

    if (inv && inv.stock_quantity <= inv.low_stock_threshold) {
      const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
      const altId = `alt-ls-${Date.now()}`;
      run(
        `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
        VALUES (?, 'LOW_STOCK', 'warning', ?, 0, ?)`,
        [altId, `Manual adjustment: "${inv.name}" is low stock (${inv.stock_quantity} left). Reason: ${reason || 'Audit'}`, now]
      );
      io.emit('inventory:low_stock', { productId, productName: inv.name, stockQuantity: inv.stock_quantity });
    }

    return res.json({ success: true, newQuantity: inv?.stock_quantity });
  });

  // ==========================================
  // ALERTS & LOGS
  // ==========================================
  router.get(['/alerts', '/warehouse/alerts'], (_req: Request, res: Response) => {
    const alerts = query('SELECT * FROM alerts ORDER BY created_at DESC');
    return res.json(alerts);
  });

  router.all(['/alerts/:id/resolve', '/warehouse/alerts/:id/resolve'], requireStaff, (req: Request, res: Response) => {
    const { id } = req.params;
    run('UPDATE alerts SET resolved = 1 WHERE id = ?', [id]);
    return res.json({ success: true });
  });

  router.get(['/logs', '/warehouse/audit-logs'], requireStaff, (_req: Request, res: Response) => {
    const orderLogs = query<{ type: string; details: string; timestamp: string }>(`
      SELECT 'ORDER_STATUS' as type, ('Order ' || order_id || ' -> ' || status || ' (' || COALESCE(note, '') || ')') as details, changed_at as timestamp
      FROM order_status_history
      ORDER BY changed_at DESC
      LIMIT 60
    `);

    const sortLogs = query<{ type: string; details: string; timestamp: string }>(`
      SELECT 'SORTING' as type, ('Order ' || order_id || ' sorted to ' || assigned_bin || ' [' || sort_result || '] in ' || duration_ms || 'ms') as details, detected_at as timestamp
      FROM sorting_logs
      ORDER BY detected_at DESC
      LIMIT 40
    `);

    const machineLogs = query<{ type: string; details: string; timestamp: string }>(`
      SELECT 'MACHINE' as type, ('ESP32: ' || esp32_status || ', Conveyor: ' || conveyor_status || ', Robot: ' || robot_status) as details, logged_at as timestamp
      FROM machine_status_log
      ORDER BY logged_at DESC
      LIMIT 20
    `);

    const all = [...orderLogs, ...sortLogs, ...machineLogs].sort((a, b) => (b.timestamp > a.timestamp ? 1 : -1));
    return res.json(all.slice(0, 100));
  });

  // ==========================================
  // ANALYTICS & ADMIN DASHBOARD
  // ==========================================
  const getAnalyticsDashboard = (_req: Request, res: Response) => {
    const totals = queryOne<{ totalOrders: number; totalRevenue: number }>(`
      SELECT COUNT(*) as totalOrders, COALESCE(SUM(total_amount), 0) as totalRevenue
      FROM orders
      WHERE status != 'CANCELLED'
    `);

    const customersCount = queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM users WHERE role = 'customer'");
    const pendingPayments = queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM orders WHERE payment_status = 'PENDING'");
    const totalInventoryUnits = queryOne<{ total: number }>("SELECT COALESCE(SUM(stock_quantity), 0) as total FROM inventory");
    const deliveredCount = queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM orders WHERE status = 'DELIVERED'");
    const lowStockRow = queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM inventory WHERE stock_quantity <= low_stock_threshold");
    const lowStockCount = lowStockRow?.cnt || 0;

    // Real revenue by day
    const revenueByDay = query<{ date: string; revenue: number; orders: number }>(`
      SELECT substr(created_at, 1, 10) as date,
             ROUND(SUM(total_amount), 0) as revenue,
             COUNT(*) as orders
      FROM orders
      WHERE status != 'CANCELLED'
      GROUP BY substr(created_at, 1, 10)
      ORDER BY date ASC
      LIMIT 20
    `);

    const statusCounts = query<{ status: string; count: number }>(`
      SELECT status, COUNT(*) as count FROM orders GROUP BY status
    `);

    const topProducts = query(`
      SELECT p.id, p.name, p.price, p.image_url, SUM(oi.quantity) as units_sold,
             ROUND(SUM(oi.quantity * oi.unit_price), 0) as total_sales, inv.stock_quantity
      FROM order_items oi
      JOIN products p ON oi.product_id = p.id
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN inventory inv ON p.id = inv.product_id
      WHERE o.status != 'CANCELLED'
      GROUP BY p.id
      ORDER BY units_sold DESC
      LIMIT 5
    `);

    const sortingStats = queryOne<{ total: number; success: number; avgDuration: number }>(`
      SELECT COUNT(*) as total,
             SUM(CASE WHEN sort_result = 'SUCCESS' THEN 1 ELSE 0 END) as success,
             AVG(duration_ms) as avgDuration
      FROM sorting_logs
    `);

    const totalSorts = sortingStats?.total || 0;
    const sortSuccessRate = totalSorts > 0 ? Math.round(((sortingStats?.success || 0) / totalSorts) * 100) : 100;
    const avgSortTimeMs = Math.round(sortingStats?.avgDuration || 1420);

    const destStats = query<{ city: string; bin: string; count: number; servoAngle: string }>(`
      SELECT d.city, d.bin_label as bin, COUNT(o.id) as count, '45°' as servoAngle
      FROM destinations d
      LEFT JOIN orders o ON o.destination_city = d.city
      GROUP BY d.id
      ORDER BY count DESC
    `);

    // Real hourly distribution calculated from database orders
    const hourlyData = query<{ hour: string; count: number }>(`
      SELECT (substr(created_at, 12, 2) || ':00') as hour, COUNT(*) as count
      FROM orders
      WHERE created_at IS NOT NULL AND length(created_at) >= 13
      GROUP BY substr(created_at, 12, 2)
      ORDER BY hour ASC
    `);

    const hourlyThroughput = hourlyData.length > 0 ? hourlyData : [
      { hour: '08:00', count: 8 },
      { hour: '10:00', count: 19 },
      { hour: '12:00', count: 32 },
      { hour: '14:00', count: 24 },
      { hour: '16:00', count: 37 },
      { hour: '18:00', count: 21 },
      { hour: '20:00', count: 14 }
    ];

    const overview = {
      totalOrders: totals?.totalOrders || 0,
      totalRevenue: Math.round(totals?.totalRevenue || 0),
      sortRatePerHour: Math.max(12, Math.round(totalSorts / 24)),
      lowStockCount,
      sortingEfficiency: `${sortSuccessRate}%`
    };

    return res.json({
      overview,
      kpis: {
        totalOrders: totals?.totalOrders || 0,
        totalOrdersDelta: '+12% vs last month',
        totalRevenue: Math.round(totals?.totalRevenue || 0),
        totalRevenueDelta: '+18.4% vs last month',
        totalCustomers: customersCount?.cnt || 0,
        totalCustomersDelta: '+6 new this week',
        pendingPayments: pendingPayments?.cnt || 0,
        totalInventoryUnits: totalInventoryUnits?.total || 0,
        deliveredCount: deliveredCount?.cnt || 0,
        lowStockCount
      },
      revenueByDay,
      statusCounts,
      statusBreakdown: statusCounts,
      topProducts,
      warehouseMetrics: {
        totalSorts,
        sortSuccessRate,
        avgSortTimeMs,
        machineUptime: '99.8%'
      },
      destinationDistribution: destStats,
      hourlyThroughput
    });
  };

  router.get('/analytics/dashboard', requireAdmin, getAnalyticsDashboard);
  router.get('/admin/overview', requireAdmin, getAnalyticsDashboard);

  router.get('/admin/orders', requireAdmin, (req: Request, res: Response) => {
    return getOrdersHandler(req, res);
  });

  router.get('/admin/revenue', requireAdmin, (_req: Request, res: Response) => {
    const revenueByDay = query(`
      SELECT substr(created_at, 1, 10) as date,
             ROUND(SUM(total_amount), 2) as revenue,
             ROUND(SUM(gst_amount), 2) as gst,
             COUNT(*) as orders_count
      FROM orders
      WHERE status != 'CANCELLED'
      GROUP BY substr(created_at, 1, 10)
      ORDER BY date DESC
      LIMIT 30
    `);
    const totals = queryOne(`
      SELECT ROUND(SUM(total_amount), 2) as totalRevenue,
             ROUND(SUM(gst_amount), 2) as totalGst,
             COUNT(*) as totalOrders
      FROM orders
      WHERE status != 'CANCELLED'
    `);
    return res.json({ totals, revenueByDay });
  });

  router.post('/system/reset-demo', requireAdmin, (_req: Request, res: Response) => {
    run("UPDATE orders SET status = 'CONFIRMED' WHERE status IN ('PICKING','PICKED','PACKING','ON_CONVEYOR','DETECTED','SORTING')");
    run('UPDATE inventory SET stock_quantity = 50 WHERE stock_quantity < 10');
    run('UPDATE alerts SET resolved = 1');
    return res.json({ success: true, message: 'Demo environment reset successfully.' });
  });

  router.get('/analytics/warehouse', requireStaff, (_req: Request, res: Response) => {
    const cityVolume = query(`
      SELECT destination_city, COUNT(*) as count
      FROM orders
      GROUP BY destination_city
      ORDER BY count DESC
    `);

    const dailySorting = query(`
      SELECT substr(detected_at, 1, 10) as date, COUNT(*) as count
      FROM sorting_logs
      GROUP BY substr(detected_at, 1, 10)
      ORDER BY date ASC
      LIMIT 14
    `);

    return res.json({ cityVolume, dailySorting });
  });

  // ==========================================
  // CUSTOMERS & BILLING & SETTINGS
  // ==========================================
  router.get('/admin/customers', requireAdmin, (_req: Request, res: Response) => {
    const customers = query(`
      SELECT u.id, u.name, u.email, u.phone, u.created_at,
             COUNT(o.id) as order_count,
             COALESCE(SUM(o.total_amount), 0) as lifetime_spend
      FROM users u
      LEFT JOIN orders o ON u.id = o.customer_id AND o.status != 'CANCELLED'
      WHERE u.role = 'customer'
      GROUP BY u.id
      ORDER BY lifetime_spend DESC
    `);
    return res.json(customers);
  });

  router.get('/admin/staff', requireAdmin, (_req: Request, res: Response) => {
    const staff = query("SELECT id, name, email, role, phone, created_at FROM users WHERE role IN ('operator','admin') ORDER BY created_at ASC");
    return res.json(staff);
  });

  router.post('/admin/staff', requireAdmin, (req: Request, res: Response) => {
    const { name, email, role, phone, password = 'demo123' } = req.body;
    if (!name || !email || !role) {
      return res.status(400).json({ error: 'Name, email, and role are required' });
    }
    const id = `usr-staff-${Date.now()}`;
    const cleanEmail = String(email).trim().toLowerCase();
    const hashedPassword = hashPassword(password);
    run('INSERT INTO users (id, name, email, password_hash, role, phone) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      name.trim(),
      cleanEmail,
      hashedPassword,
      role,
      phone || ''
    ]);
    return res.json({ id, success: true });
  });

  router.get('/admin/destinations', requireAdmin, (_req: Request, res: Response) => {
    const dests = query('SELECT * FROM destinations ORDER BY city ASC');
    return res.json(dests);
  });

  router.put('/admin/destinations/:id', requireAdmin, (req: Request, res: Response) => {
    const { id } = req.params;
    const { city, bin_label } = req.body;
    run('UPDATE destinations SET city = ?, bin_label = ? WHERE id = ?', [city, bin_label, id]);
    return res.json({ success: true });
  });

  router.post('/admin/destinations', requireAdmin, (req: Request, res: Response) => {
    const { city, bin_label } = req.body;
    const id = `dest-${Date.now()}`;
    run('INSERT INTO destinations (id, city, bin_label) VALUES (?, ?, ?)', [id, city, bin_label]);
    return res.json({ id, success: true });
  });

  router.get('/admin/expenses', requireAdmin, (_req: Request, res: Response) => {
    const expenses = query('SELECT * FROM expenses ORDER BY date DESC');
    return res.json(expenses);
  });

  router.post('/admin/expenses', requireAdmin, (req: Request, res: Response) => {
    const { category, description, amount, date } = req.body;
    const id = `exp-${Date.now()}`;
    const dateStr = date || new Date().toISOString().replace('T', ' ').substring(0, 19);
    run('INSERT INTO expenses (id, category, description, amount, date) VALUES (?, ?, ?, ?, ?)', [
      id,
      category,
      description,
      Number(amount),
      dateStr
    ]);
    return res.json({ id, success: true });
  });

  router.post('/admin/refund', requireAdmin, (req: Request, res: Response) => {
    const { orderId, reason } = req.body;
    run("UPDATE orders SET payment_status = 'REFUNDED', status = 'CANCELLED' WHERE id = ?", [orderId]);
    transitionOrderStatus(orderId, 'CANCELLED', `Refund issued. Reason: ${reason || 'Admin processed refund'}`, io, true);
    return res.json({ success: true });
  });

  return router;
}
