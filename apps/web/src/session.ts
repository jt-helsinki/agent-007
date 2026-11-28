import type { ProductApi } from './collections'
import { deleteProductImage, listProductAudit, listProductImages, listProducts, getProduct, reorderProductImages, setPrimaryProductImage, updateProduct } from './server/products'

/** The server functions the product collections call, as the browser reaches them (Start's generated RPC). Nothing runs at import time. */
export function createBrowserApi(): ProductApi {
  return {
    list: (input) => listProducts({ data: input }),
    get: (id) => getProduct({ data: { id } }),
    update: (input) => updateProduct({ data: input }),
    listImages: (productId) => listProductImages({ data: { productId } }),
    reorderImages: (input) => reorderProductImages({ data: input }),
    setPrimaryImage: (input) => setPrimaryProductImage({ data: input }),
    deleteImage: (input) => deleteProductImage({ data: input }),
    listAudit: (input) => listProductAudit({ data: input }),
  }
}
